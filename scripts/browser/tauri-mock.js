// The production bundle creates the Channel and parses every byte in xterm.
// This side implements the native IPC calls used by the browser regressions.
(() => {
  const callbacks = new Map();
  const listeners = new Map();
  const ptys = [];
  const label = sessionStorage.getItem("windowLabel") ?? "main";
  let nextId = 1;
  const preferences = {
    _version: 11,
    terminalFontFamily: "Kite Mono",
    terminalFontSize: 14,
    terminalWebglEnabled: true,
    terminalCursorAnimation: "smooth",
    ...JSON.parse(sessionStorage.getItem("preferences") ?? "{}"),
  };

  function emit(event, payload) {
    for (const [id, listener] of listeners) {
      if (listener.event === event) callbacks.get(id)({ event, id, payload });
    }
  }

  const decoder = new TextDecoder();
  async function invoke(command, args, options) {
    switch (command) {
      case "pty_open": {
        const deliver = callbacks.get(args.onData.id);
        if (!deliver) throw new Error("pty_open has no registered data Channel");
        return ptys.push({ deliver, cwd: args.cwd, shell: args.shell, index: 0, writes: [], sizes: [[args.cols, args.rows]] });
      }
      case "pty_close":
        ptys[args.id - 1].closed = true;
        break;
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
      case "plugin:app|version":
        return "2.0.3";
      case "check_for_update": {
        if (sessionStorage.getItem("mockUpdate")) {
          return {
            latest: "9.9.9",
            notes: "## 本版亮点\n- 改进 **更新体验**",
            download_url: null,
            sha256: null,
            release_page: "https://github.com/kelongyan/Kite/releases",
            source: "gitee",
          };
        }
        // The startup update check must stay silent (no newer release) so the
        // dialog never pops over unrelated regressions.
        return {
          latest: null,
          notes: null,
          download_url: null,
          sha256: null,
          release_page: "https://github.com/kelongyan/Kite/releases",
          source: "gitee",
        };
      }
      case "plugin:store|load":
        return 1;
      case "plugin:store|entries":
        return Object.entries(preferences);
      case "plugin:store|get":
        if (args.key === "sessionLayout" && sessionStorage.getItem("failRestore")) {
          throw new Error("Layout unavailable");
        }
        if (args.key === "sessionLayout" && sessionStorage.getItem("holdRestore")) {
          await new Promise(resolve => { window.terminalProbe.resumeRestore = resolve; });
        }
        return [preferences[args.key], Object.hasOwn(preferences, args.key)];
      case "plugin:store|set":
        preferences[args.key] = args.value;
        break;
      case "plugin:event|listen":
        listeners.set(args.handler, args);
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
    metadata: { currentWindow: { label }, currentWebview: { label } },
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
    preferences,
    openDirectory(path) {
      for (const [id, { event, target }] of listeners) {
        if (event === "kite:open-launch-dir" && target?.label === label) {
          callbacks.get(id)({ event, id, payload: path });
        }
      }
    },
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
