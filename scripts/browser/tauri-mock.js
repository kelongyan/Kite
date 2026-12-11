// The production bundle creates the Channel and parses every byte in xterm.
// This side implements the native IPC calls used by the browser regressions.
(() => {
  const callbacks = new Map();
  const listeners = new Map();
  const ptys = [];
  let nextId = 1;
  const preferences = {
    _version: 11,
    terminalFontFamily: "Kite Mono",
    terminalFontSize: 14,
    terminalWebglEnabled: true,
    terminalCursorAnimation: "smooth",
  };

  function emit(event, payload) {
    for (const [id, name] of listeners) {
      if (name === event) callbacks.get(id)({ event, id, payload });
    }
  }

  const decoder = new TextDecoder();
  async function invoke(command, args, options) {
    switch (command) {
      case "pty_open": {
        const deliver = callbacks.get(args.onData.id);
        if (!deliver) throw new Error("pty_open has no registered data Channel");
        return ptys.push({ deliver, index: 0, writes: [], sizes: [[args.cols, args.rows]] });
      }
      case "pty_write": {
        const id = Number(new Headers(options.headers).get("x-pty-id"));
        ptys[id - 1].writes.push(decoder.decode(args));
        break;
      }
      case "pty_resize":
        ptys[args.id - 1].sizes.push([args.cols, args.rows]);
        break;
      case "pty_has_foreground_job":
      case "pty_has_foreground_process":
        return false;
      case "plugin:path|resolve_directory":
        return "C:/test-home";
      case "plugin:store|load":
        return 1;
      case "plugin:store|entries":
        return Object.entries(preferences);
      case "plugin:store|get":
        return [preferences[args.key], Object.hasOwn(preferences, args.key)];
      case "plugin:store|set":
        preferences[args.key] = args.value;
        break;
      case "plugin:event|listen":
        listeners.set(args.handler, args.event);
        return args.handler;
      case "plugin:event|unlisten":
        listeners.delete(args.eventId);
        break;
      case "plugin:event|emit":
        emit(args.event, args.payload);
        break;
    }
    return null;
  }

  window.__TAURI_INTERNALS__ = {
    invoke,
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback(callback, once) {
      const id = nextId++;
      callbacks.set(id, (message) => {
        if (once) callbacks.delete(id);
        return callback(message);
      });
      return id;
    },
    unregisterCallback: (id) => callbacks.delete(id),
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event, id) => callbacks.delete(id),
  };
  window.__TAURI_OS_PLUGIN_INTERNALS__ = { platform: "windows" };

  const encoder = new TextEncoder();
  window.terminalProbe = {
    ptys,
    send(id, data) {
      const pty = ptys[id - 1];
      const start = pty.writes.length;
      const bytes = typeof data === "string" ? encoder.encode(data) : Uint8Array.from(data);
      pty.deliver({ index: pty.index++, message: bytes.buffer });
      return start;
    },
    setWebgl(value) {
      preferences.terminalWebglEnabled = value;
      emit("kite://prefs-changed", { key: "terminalWebglEnabled", value });
    },
  };
})();
