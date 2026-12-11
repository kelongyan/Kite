"""Win32 transport for the width probe. All console I/O is on the private HPCON."""

import _winapi
import ctypes as ct
import msvcrt
import os
import subprocess
from contextlib import contextmanager, ExitStack
from ctypes import wintypes as wt


kernel = ct.WinDLL("kernel32", use_last_error=True)
ptr = ct.c_void_p
coord = wt._COORD


def bind(lib, name, result, *args):
    func = getattr(lib, name)
    func.argtypes = args
    func.restype = result
    return func


def checked(result):
    if not result:
        raise ct.WinError(ct.get_last_error())
    return result


class StartupInfoEx(ct.Structure):
    # STARTUPINFOW followed by the process attribute list.
    _fields_ = [
        ("cb", wt.DWORD), ("reserved", ptr), ("desktop", ptr), ("title", ptr),
        ("geometry", wt.DWORD * 7), ("flags", wt.DWORD), ("show", wt.WORD),
        ("reserved_size", wt.WORD), ("reserved_bytes", ptr), ("stdio", ptr * 3),
        ("attributes", ptr),
    ]


class ProcessInfo(ct.Structure):
    _fields_ = [("process", ptr), ("thread", ptr), ("pid", wt.DWORD), ("tid", wt.DWORD)]


class ScreenInfo(ct.Structure):
    _fields_ = [("size", coord), ("cursor", coord), ("attr", wt.WORD),
                ("window", wt.SMALL_RECT), ("maximum", coord)]


class CharInfo(ct.Structure):
    _fields_ = [("unit", wt.WORD), ("attr", wt.WORD)]


@contextmanager
def pseudoconsole(dll, cols, rows, flags):
    api = ct.WinDLL(str(dll), use_last_error=True)
    create = bind(api, "CreatePseudoConsole", ct.c_long, coord, ptr, ptr, wt.DWORD, wt.PHANDLE)
    close = bind(api, "ClosePseudoConsole", None, ptr)
    with ExitStack() as owned:
        # ctypes keeps an explicit LoadLibrary reference. Release it after the
        # last call so a DLL extracted for this run can be removed on Windows.
        owned.callback(bind(kernel, "FreeLibrary", wt.BOOL, ptr), api._handle)
        with ExitStack() as host_ends:
            stdin, to_host = os.pipe()
            host_ends.callback(os.close, stdin)
            owned.callback(os.close, to_host)
            from_host, stdout = os.pipe()
            owned.callback(os.close, from_host)
            host_ends.callback(os.close, stdout)
            hpc = wt.HANDLE()
            hr = create(coord(cols, rows), msvcrt.get_osfhandle(stdin),
                        msvcrt.get_osfhandle(stdout), flags, ct.byref(hpc))
            if hr < 0:
                raise OSError(f"CreatePseudoConsole HRESULT 0x{hr & 0xffffffff:08x}")
        try:
            yield hpc, from_host, to_host
        finally:
            close(hpc)  # The output reader must keep draining through close.


@contextmanager
def attached_process(hpc, argv):
    init = bind(kernel, "InitializeProcThreadAttributeList", wt.BOOL, ptr, wt.DWORD, wt.DWORD, ptr)
    update = bind(kernel, "UpdateProcThreadAttribute", wt.BOOL, ptr, wt.DWORD,
                  ct.c_size_t, ptr, ct.c_size_t, ptr, ptr)
    delete = bind(kernel, "DeleteProcThreadAttributeList", None, ptr)
    spawn = bind(kernel, "CreateProcessW", wt.BOOL, wt.LPCWSTR, wt.LPWSTR, ptr, ptr,
                 wt.BOOL, wt.DWORD, ptr, wt.LPCWSTR, ptr, ptr)
    size = ct.c_size_t()
    init(None, 1, 0, ct.byref(size))
    attrs = ct.create_string_buffer(size.value)
    checked(init(attrs, 1, 0, ct.byref(size)))
    try:
        checked(update(attrs, 0, 0x20016, hpc, ct.sizeof(hpc), None, None))
        startup = StartupInfoEx(cb=ct.sizeof(StartupInfoEx), attributes=ct.addressof(attrs))
        startup.flags = 0x100  # STARTF_USESTDHANDLES, as in portable-pty
        startup.stdio[:] = [ptr(-1).value] * 3
        info = ProcessInfo()
        cmdline = ct.create_unicode_buffer(subprocess.list2cmdline(list(map(str, argv))))
        checked(spawn(str(argv[0]), cmdline, None, None, False, 0x80000, None, None,
                      ct.byref(startup), ct.byref(info)))
    finally:
        delete(attrs)
    _winapi.CloseHandle(info.thread)
    try:
        yield info
    finally:
        if _winapi.WaitForSingleObject(info.process, 0) == _winapi.WAIT_TIMEOUT:
            _winapi.TerminateProcess(info.process, 2)
            _winapi.WaitForSingleObject(info.process, 5000)
        _winapi.CloseHandle(info.process)


class ProcessEntry(ct.Structure):
    _fields_ = [("size", wt.DWORD), ("usage", wt.DWORD), ("pid", wt.DWORD), ("heap", ptr),
                ("module", wt.DWORD), ("threads", wt.DWORD), ("parent", wt.DWORD),
                ("priority", wt.LONG), ("flags", wt.DWORD), ("exe", wt.WCHAR * 260)]


def console_children():
    # GetConsoleWindow in a pseudoconsole can belong to the client itself.
    # Attribute the new host by parentage, then query its actual image path.
    snapshot = bind(kernel, "CreateToolhelp32Snapshot", ptr, wt.DWORD, wt.DWORD)(2, 0)
    if snapshot == ptr(-1).value:
        raise ct.WinError(ct.get_last_error())
    try:
        entry = ProcessEntry(size=ct.sizeof(ProcessEntry))
        present = checked(bind(kernel, "Process32FirstW", wt.BOOL, ptr, ptr)(snapshot, ct.byref(entry)))
        advance = bind(kernel, "Process32NextW", wt.BOOL, ptr, ptr)
        children = set()
        while present:
            if entry.parent == os.getpid() and entry.exe.lower() in {"conhost.exe", "openconsole.exe"}:
                children.add(entry.pid)
            present = advance(snapshot, ct.byref(entry))
        return children
    finally:
        _winapi.CloseHandle(snapshot)


def console_host(pid):
    process = checked(bind(kernel, "OpenProcess", ptr, wt.DWORD, wt.BOOL, wt.DWORD)(0x1000, False, pid))
    try:
        path = ct.create_unicode_buffer(32768)
        size = wt.DWORD(len(path))
        query = bind(kernel, "QueryFullProcessImageNameW", wt.BOOL, ptr, wt.DWORD, wt.LPWSTR, wt.LPDWORD)
        checked(query(process, 0, path, ct.byref(size)))
        return {"pid": pid, "path": path.value}
    finally:
        _winapi.CloseHandle(process)


class Screen:
    def __init__(self, fd):
        self.handle = msvcrt.get_osfhandle(fd)

    def enable_utf8_vt(self):
        mode = wt.DWORD()
        checked(bind(kernel, "GetConsoleMode", wt.BOOL, ptr, wt.LPDWORD)(self.handle, ct.byref(mode)))
        # Processed output, wrap at EOL, VT processing and delayed wrap.
        checked(bind(kernel, "SetConsoleMode", wt.BOOL, ptr, wt.DWORD)(self.handle, mode.value | 0xf))
        checked(bind(kernel, "SetConsoleOutputCP", wt.BOOL, wt.UINT)(65001))

    def snapshot(self, cols, rows):
        cells = (CharInfo * (cols * rows))()
        rect = wt.SMALL_RECT(0, 0, cols - 1, rows - 1)
        read = bind(kernel, "ReadConsoleOutputW", wt.BOOL, ptr, ptr, coord, coord, ptr)
        checked(read(self.handle, cells, coord(cols, rows), coord(0, 0), ct.byref(rect)))
        if (rect.Right, rect.Bottom) != (cols - 1, rows - 1):
            raise RuntimeError("clipped native readback")
        info = ScreenInfo()
        checked(bind(kernel, "GetConsoleScreenBufferInfo", wt.BOOL, ptr, ptr)(self.handle, ct.byref(info)))
        if (info.size.X, info.size.Y) != (cols, rows):
            raise RuntimeError(f"unexpected console size {info.size.X}x{info.size.Y}")
        grid = [[(c.unit, (c.attr >> 8) & 3) for c in cells[i:i + cols]]
                for i in range(0, len(cells), cols)]
        return {"cursor": [info.cursor.Y + 1, info.cursor.X + 1], "cells": grid}


def set_title(title):
    checked(bind(kernel, "SetConsoleTitleW", wt.BOOL, wt.LPCWSTR)(title))


def exit_code(info):
    if _winapi.WaitForSingleObject(info.process, 0) == _winapi.WAIT_TIMEOUT:
        return None
    return _winapi.GetExitCodeProcess(info.process)
