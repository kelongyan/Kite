"""Production browser regressions. Run pnpm build, then python -B scripts/browser/test_terminal.py."""

import threading
import time
import unittest
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import TimeoutError as PlaywrightTimeout
from playwright.sync_api import expect, sync_playwright


HERE = Path(__file__).resolve().parent
DIST = HERE.parents[1] / "dist"
VIEWPORT = {"width": 1100, "height": 700}
SCREEN = 'main [aria-hidden="false"] .xterm-screen'
TIMEOUT_MS = 10_000
CSI = "\x1b["
OSC = "\x1b]"
CPR = r"\x1b\[(\d+);(\d+)R"


class AssetHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript",
                      ".css": "text/css", ".woff2": "font/woff2"}

    def log_request(self, *args):
        pass


@contextmanager
def serve_dist():
    if not (DIST / "index.html").is_file():
        raise RuntimeError(f"Missing {DIST / 'index.html'}. Run pnpm build first.")
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(AssetHandler, directory=DIST)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/"
        finally:
            server.shutdown()
            thread.join()


class TerminalBrowserTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.url = cls.enterClassContext(serve_dist())
        playwright = cls.enterClassContext(sync_playwright())
        cls.browser = cls.enterClassContext(playwright.chromium.launch(
            headless=True, args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
        ))
        print(f"Chromium {cls.browser.version}, serving {DIST} at {cls.url}", flush=True)

    def setUp(self):
        context = self.enterContext(self.browser.new_context(
            viewport=VIEWPORT, device_scale_factor=1, color_scheme="dark", reduced_motion="no-preference",
        ))
        context.set_default_timeout(TIMEOUT_MS)
        context.add_init_script(path=HERE / "tauri-mock.js")
        self.page = context.new_page()
        errors = []
        self.page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(self.assertEqual, errors, [], "uncaught error in the production page")
        self.page.goto(self.url, wait_until="domcontentloaded")
        self.screen = self.page.locator(SCREEN)
        self.wait_for("() => terminalProbe.ptys.length === 1", "initial pty_open")
        self.wait_renderer("WebGL")

    def wait_for(self, condition, description, arg=None):
        try:
            handle = self.page.wait_for_function(condition, arg=arg)
        except PlaywrightTimeout:
            self.fail(f"Timed out after {TIMEOUT_MS} ms waiting for {description}")
        try:
            return handle.json_value()
        finally:
            handle.dispose()

    def wait_renderer(self, name):
        self.wait_for("""([selector, name]) => {
          const screen = document.querySelector(selector);
          if (!screen?.checkVisibility({visibilityProperty: true})) return false;
          if (screen.querySelector('.xterm-rows')) return name === 'DOM';
          return name === 'WebGL' && [...screen.querySelectorAll('canvas')].some(c => {
            const gl = c.getContext('webgl2');
            return gl && !gl.isContextLost() && c.width > 0 && c.height > 0;
          });
        }""", f"visible xterm {name} renderer", [SCREEN, name])

    def send(self, data, pty=1):
        return self.page.evaluate("([id, data]) => terminalProbe.send(id, data)", [pty, data])

    def query(self, data, pattern, pty=1):
        start = self.send(data, pty)
        return self.wait_for("""([id, start, pattern]) => {
          const writes = terminalProbe.ptys[id - 1].writes.slice(start).join('');
          return new RegExp(pattern).exec(writes)?.slice(1).map(Number);
        }""", f"PTY {pty} to answer {data!r} with {pattern!r}", [pty, start, pattern])

    def mode(self, number, pty=1):
        return self.query(f"{CSI}?{number}$p", rf"\x1b\[\?{number};(\d+)\$y", pty)[0]

    def grid(self, pty=1):
        # CUP clips to the last addressable cell; xterm reports it via pty_write.
        rows, cols = self.query(f"\x1b7{CSI}9999;9999H{CSI}6n\x1b8", CPR, pty)
        return cols, rows

    def test_external_directory_keeps_running_tabs(self):
        self.send(f"{OSC}133;C;build\a")
        self.page.evaluate(r"terminalProbe.openDirectory('D:\\two')")
        expect(self.page.get_by_role("tab")).to_have_count(2)
        self.wait_for("() => terminalProbe.ptys.length === 2", "directory PTY")
        self.assertEqual(self.page.evaluate("terminalProbe.ptys[1].cwd"), "D:/two")
        self.assertFalse(self.page.evaluate("terminalProbe.ptys[0].closed"))
        self.page.get_by_role("tab").first.click()
        self.assertTrue(self.grid()[0] > 0)

    def test_secondary_window_keeps_literal_path_and_main_snapshot(self):
        self.page.evaluate("""() => {
          sessionStorage.windowLabel = 'main-2';
          sessionStorage.preferences = JSON.stringify({sessionRestore: true, sessionLayout: 'primary'});
        }""")
        self.page.goto(self.url + "?cwd=D:/work%2520folder%20%2B%20%E6%B5%8B%E8%AF%95")
        self.wait_for("() => terminalProbe.ptys.length === 1", "secondary PTY")
        self.assertEqual(self.page.evaluate("terminalProbe.ptys[0].cwd"), "D:/work%20folder + 测试")
        self.page.get_by_title("新建标签", exact=True).click()
        self.wait_for("() => terminalProbe.ptys.length === 2", "new home PTY")
        self.assertEqual(self.page.evaluate("terminalProbe.ptys[1].cwd"), "C:/test-home")
        self.page.wait_for_timeout(1000)  # Past the layout save debounce.
        self.assertEqual(self.page.evaluate("terminalProbe.preferences.sessionLayout"), "primary")

    def test_startup_update_prompt_and_dismissal(self):
        self.page.evaluate("() => sessionStorage.setItem('mockUpdate', '1')")
        self.page.reload(wait_until="domcontentloaded")
        dialog = self.page.get_by_role("dialog")
        expect(dialog).to_be_visible(timeout=TIMEOUT_MS)
        expect(dialog.get_by_text("v9.9.9")).to_be_visible()
        dialog.get_by_role("button", name="关闭").click()
        expect(dialog).to_be_hidden()
        record = self.page.evaluate(
            "() => JSON.parse(localStorage.getItem('kite-update-dismissed'))"
        )
        self.assertEqual(record["version"], "9.9.9")

    def test_restore_finishes_before_first_spawn_and_save(self):
        self.page.evaluate("""() => {
          sessionStorage.holdRestore = '1';
          sessionStorage.preferences = JSON.stringify({sessionRestore: true, sessionLayout: {
            version: 1, activeTabIndex: 1, tabs: ['D:/cold', 'D:/active'].map(cwd => ({
              paneTree: {kind: 'leaf', cwd}, activeLeafIndex: 0
            }))
          }});
        }""")
        self.page.reload(wait_until="commit")
        self.wait_for("() => !!window.terminalProbe?.resumeRestore", "pending restore")
        self.page.wait_for_timeout(1000)
        self.assertEqual(self.page.evaluate("terminalProbe.ptys.length"), 0)
        self.page.evaluate("terminalProbe.resumeRestore()")
        expect(self.page.get_by_role("tab")).to_have_count(2)
        self.wait_for("() => terminalProbe.ptys.length === 1", "restored active PTY")
        self.assertEqual(self.page.evaluate("terminalProbe.ptys[0].cwd"), "D:/active")

    def test_failed_restore_opens_shell_without_overwriting_snapshot(self):
        self.page.evaluate("""() => {
          sessionStorage.failRestore = '1';
          sessionStorage.preferences = JSON.stringify({sessionRestore: true, sessionLayout: {
            version: 1, activeTabIndex: 0, tabs: [{paneTree: {kind: 'leaf', cwd: 'D:/saved'}}]
          }});
        }""")
        self.page.reload()
        self.wait_for("() => terminalProbe.ptys.length === 1", "fallback shell")
        self.send(f"{OSC}7;file:///C:/test-home\a")
        self.page.wait_for_timeout(1000)
        self.assertEqual(self.page.evaluate("terminalProbe.preferences.sessionLayout.tabs[0].paneTree.cwd"),
                         "D:/saved")
        for enabled in (False, True):
            self.page.evaluate("""value => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
              event: 'kite://prefs-changed', payload: {key: 'sessionRestore', value}
            })""", enabled)
            self.page.evaluate("() => new Promise(requestAnimationFrame)")
        self.wait_for("() => terminalProbe.preferences.sessionLayout.tabs[0].paneTree.cwd === 'C:/test-home'",
                      "save after explicitly re-enabling session restore")

    def test_zoomed_pane_follows_keyboard_focus(self):
        self.page.emulate_media(color_scheme="light", reduced_motion="reduce")
        self.page.keyboard.press("Control+=")
        self.page.keyboard.press("Control+d")
        self.wait_for("() => terminalProbe.ptys.length === 2", "split PTY")
        self.page.keyboard.press("Control+Shift+Enter")
        panes = self.page.locator("[data-pane-leaf]")
        expect(panes).to_have_count(1)
        second = panes.get_attribute("data-pane-leaf")
        self.page.keyboard.press("Control+]")
        expect(panes).not_to_have_attribute("data-pane-leaf", second)
        expect(panes.locator("textarea:visible")).to_be_focused()
        self.page.keyboard.press("k")
        self.wait_for("() => terminalProbe.ptys[0].writes.includes('k')", "key in the visible pane")
        self.page.keyboard.press("Control+Shift+Enter")
        expect(panes).to_have_count(2)
        self.assertEqual(self.page.evaluate("terminalProbe.ptys.length"), 2)

    def test_background_bell_respects_command_status(self):
        self.page.get_by_title("新建标签", exact=True).click()
        first = self.page.get_by_role("tab").first
        self.send("\a")
        expect(first.locator(".kite-tab-bell-dot")).to_have_count(1, timeout=1500)
        self.send(f"{OSC}133;C;build\a\a")
        expect(first.locator(".kite-tab-running-dot")).to_have_count(1)
        self.send(f"{OSC}133;D;0\a\a")
        expect(first.locator(".kite-dot-ok")).to_have_count(1)

    def fitted_grid(self, stage):
        deadline = time.monotonic() + TIMEOUT_MS / 1000
        previous = None
        while time.monotonic() < deadline:
            cols, rows = self.grid()
            width, height, available_w, available_h = self.screen.evaluate("""screen => {
              const term = screen.closest('.xterm');
              const parent = term.parentElement;
              const style = getComputedStyle(term);
              const bar = term.querySelector('.scrollbar.vertical');
              const reserved = parseFloat(bar?.style.width) || 0;
              const {width, height} = screen.getBoundingClientRect();
              return [width, height,
                parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - reserved,
                parent.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)];
            }""")
            sizes = self.page.evaluate("terminalProbe.ptys[0].sizes")
            sample = (cols, rows, sizes, width, height, available_w, available_h)
            if previous != sample:
                previous, since = sample, time.monotonic()
            # Include the deferred native resize in the observation. Pixel rounding
            # can cost one pixel; an unused whole cell is a bad fit.
            fits = (-1 <= available_w - width < width / cols + 1 and
                    -1 <= available_h - height < height / rows + 1)
            if fits and sizes[-1] == [cols, rows] and time.monotonic() - since >= 0.35:
                print(f"  {stage}: {cols}x{rows}, PTY {sizes[-1]}", flush=True)
                return cols, rows
            time.sleep(0.05)
        self.fail(f"{stage}: grid={cols}x{rows}, PTY open/resizes={sizes}, "
                  f"screen={width}x{height}, available={available_w}x{available_h}")

    def test_first_grid_and_resize_round_trip(self):
        first = self.fitted_grid("first WebGL screen")
        opened = self.page.evaluate("terminalProbe.ptys[0].sizes[0]")
        self.assertEqual(opened, list(first), "pty_open used a different grid from the first screen")
        for renderer in ("WebGL", "DOM"):
            if renderer == "DOM":
                self.page.evaluate("terminalProbe.setWebgl(false)")
                self.wait_renderer(renderer)
            initial = first if renderer == "WebGL" else self.fitted_grid("switch to DOM")
            self.page.set_viewport_size({"width": 1101, "height": 701})
            self.fitted_grid(f"{renderer} +1px")
            self.page.set_viewport_size(VIEWPORT)
            self.assertEqual(self.fitted_grid(f"{renderer} restored"), initial)
            # The 1px nudge can stay inside one cell. Also force a native resize
            # in both axes, so losing the ResizeObserver cannot pass this test.
            self.page.set_viewport_size({"width": 940, "height": 600})
            cols, rows = self.fitted_grid(f"{renderer} smaller viewport")
            self.assertLess(cols, initial[0])
            self.assertLess(rows, initial[1])
            self.page.set_viewport_size(VIEWPORT)
            self.assertEqual(self.fitted_grid(f"{renderer} full viewport"), initial)
        self.page.evaluate("terminalProbe.setWebgl(true)")
        self.wait_renderer("WebGL")
        self.assertEqual(self.fitted_grid("switch back to WebGL"), first)

    def test_main_screen_dectcem_hides_cursor(self):
        cols, rows = self.grid()
        self.send(f"{CSI}3;4H{CSI}?25h")
        overlay = self.screen.locator(".kite-terminal-cursor-overlay")
        expect(overlay).to_be_visible(timeout=TIMEOUT_MS)
        # Give the inverse spaces their own foreground for a theme-independent paint control.
        inverse = f"{CSI}38;2;20;40;196;7m"
        self.send(f"{CSI}?25l{CSI}2J{CSI}3;4H{inverse} {CSI}0m  {inverse}   {CSI}0m")
        self.assertEqual(self.mode(1049), 2, "expected the primary screen")
        self.assertEqual(self.mode(25), 2, "xterm still reports a visible cursor")
        expect(overlay).to_be_hidden()
        expect(self.screen.locator(".kite-terminal-cursor-overlay-mask")).to_be_hidden()

        box = self.screen.bounding_box()
        cw, ch = box["width"] / cols, box["height"] / rows

        def painted_cell(column):
            return self.page.screenshot(clip={
                "x": round(box["x"] + (column - 1) * cw), "y": round(box["y"] + 2 * ch),
                "width": round(cw), "height": round(ch),
            }, caret="initial")

        # Compare same-size lossless compositor crops from this run. Column 4 is
        # an isolated inverse space, 8 lies inside an inverse run, 10 is the caret.
        blank, reverse = painted_cell(5), painted_cell(8)
        self.assertTrue(blank != reverse, "inverse-space contrast control is blank")
        self.assertTrue(painted_cell(4) == reverse, "isolated inverse cell was repainted")
        self.assertTrue(painted_cell(10) == blank, "cursor still painted at its reported position")

    def test_conpty_dom_marker_columns(self):
        self.page.evaluate("terminalProbe.setWebgl(false)")
        self.wait_renderer("DOM")
        cases = [("A👩\u200d💻Z", 7), ("A⚠\ufe0fZ", 4), ("A\ufe0f\ufe0e\u200d\u200dZ", 6),
                 ("A\U000e0100\u200cZ", 4), ("A\u0301\ufe0fZ", 4), ("A字Z", 4), ("Ae\u0301Z", 4), ("ABCZ", 4)]

        def write_and_check_cpr(samples, pty=1):
            for y, (line, column) in enumerate(samples, 1):
                position = self.query(f"{CSI}{y};1H{line}{CSI}6n", CPR, pty)
                self.assertEqual(position, [y, column + 1], line)

        def check_paint(stage, cols, samples=cases):
            for y, (line, column) in enumerate(samples):
                row = self.screen.locator(".xterm-rows > div").nth(y)
                expect(row).to_contain_text(line)
                measured = row.evaluate("""(row, cols) => {
                  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
                  while (walker.nextNode()) {
                    const node = walker.currentNode;
                    const start = node.data.indexOf('Z');
                    if (start < 0) continue;
                    const range = new Range();
                    range.setStart(node, start);
                    range.setEnd(node, start + 1);
                    const box = row.getBoundingClientRect();
                    return 1 + (range.getBoundingClientRect().left - box.left) * cols / box.width;
                  }
                  throw Error('missing DOM marker');
                }""", cols)
                with self.subTest(stage=stage, text=line):
                    self.assertAlmostEqual(measured, column, delta=0.2, msg=f"{stage}: {line!r} marker")

        write_and_check_cpr(cases)
        cols, _ = self.grid()
        check_paint("first paint", cols)
        self.screen.locator("textarea").evaluate("el => el.blur()")
        check_paint("blur repaint", cols)
        self.page.evaluate("terminalProbe.setWebgl(true)")
        self.wait_renderer("WebGL")
        self.page.evaluate("terminalProbe.setWebgl(false)")
        self.wait_renderer("DOM")
        check_paint("back from WebGL", self.grid()[0])
        self.page.evaluate("""() => window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
          event: 'kite://prefs-changed', payload: {key: 'terminalFontSize', value: 18}
        })""")
        expect(self.screen.locator(".xterm-rows")).to_have_css("font-size", "18px")
        cols, _ = self.fitted_grid("18px DOM")
        check_paint("larger font", cols)

        self.send(f"{CSI}999;1H" + "\r\n" * (len(cases) + 1) + "SCROLL-END")
        expect(self.screen.locator(".xterm-rows")).to_contain_text("SCROLL-END")
        expect(self.screen.locator(".xterm-rows")).not_to_contain_text(cases[0][0])
        self.screen.locator("textarea").focus()
        self.page.keyboard.press("Shift+PageUp")
        check_paint("scrollback", cols)

        self.page.get_by_title("新建标签", exact=True).click()
        self.wait_for("() => terminalProbe.ptys.length === 2", "second pty_open")
        self.page.evaluate("""() => {
          const pty = terminalProbe.ptys[1];
          pty.deliver({index: pty.index++, message: {textMeasurement: 'openconsole-graphemes'}});
        }""")
        clusters = [("A👩\u200d💻Z", 4), ("A⚠\ufe0fZ", 4), ("Ae\u0301Z", 3)]
        write_and_check_cpr(clusters, 2)
        check_paint("OpenConsole", self.grid(2)[0], clusters)

    def test_switch_keeps_the_terminal_surface_painted(self):
        self.page.evaluate("terminalProbe.setWebgl(false)")
        self.wait_renderer("DOM")
        for pty in (1, 2):
            if pty == 2:
                self.page.get_by_title("新建标签", exact=True).click()
                self.wait_for("() => terminalProbe.ptys.length === 2", "second PTY")
            self.send(f"{CSI}?1049h{CSI}HREADY-{pty}", pty)
            expect(self.screen.locator(".xterm-rows")).to_contain_text(f"READY-{pty}")

        first = self.page.get_by_role("tab").first
        # Allow the previous entrance to end, so this also exercises the
        # regular switch animation rather than the rapid-switch shortcut.
        self.page.evaluate("() => Promise.all(document.getAnimations().filter(a => "
                           "a.animationName?.startsWith('kite-stage-')).map(a => a.finished.catch(() => {})))")
        first.evaluate("""tab => tab.addEventListener('click', () => {
          window.switchFrames = [];
          const sample = () => {
            const stage = document.querySelector('main [aria-hidden="false"]');
            const rows = stage?.querySelector('.xterm-rows');
            switchFrames.push([Number(getComputedStyle(stage).opacity),
              rows?.checkVisibility({visibilityProperty: true}) && rows.textContent.includes('READY-1')]);
            if (switchFrames.length < 10) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }, {capture: true, once: true})""")
        first.click()
        frames = self.wait_for("() => window.switchFrames?.length === 10 && switchFrames", "switch paint samples")
        self.assertTrue(all(opacity == 1 and ready for opacity, ready in frames), frames)

    def test_webgl_loss_keeps_the_same_pty_visible(self):
        self.send(f"{CSI}?1049h{CSI}HBEFORE-LOSS")
        self.assertEqual(self.mode(1049), 1)
        result = self.screen.evaluate("""async screen => {
          const gl = [...screen.querySelectorAll('canvas')].map(c => c.getContext('webgl2')).find(Boolean);
          const extension = gl?.getExtension('WEBGL_lose_context');
          if (!extension) throw new Error('missing WebGL loss test extension');
          const lost = new Promise(done => gl.canvas.addEventListener('webglcontextlost', done, {once: true}));
          extension.loseContext();
          await lost;
          terminalProbe.send(1, '\\r\\nAFTER-LOSS');
          for (let frame = 1; frame <= 6; frame++) {
            await new Promise(requestAnimationFrame);
            const rows = screen.querySelector('.xterm-rows');
            if (rows?.checkVisibility({visibilityProperty: true}) && rows.textContent.includes('AFTER-LOSS')) {
              return {frame, sameBuffer: rows.textContent.includes('BEFORE-LOSS')};
            }
          }
          return null;
        }""")
        self.assertIsNotNone(result, "GPU loss left an already populated terminal blank")
        self.assertTrue(result["sameBuffer"], result)
        self.wait_renderer("WebGL")
        self.assertEqual(self.mode(1049), 1)
        self.assertEqual(self.page.evaluate("terminalProbe.ptys.length"), 1)

    def test_evicted_tui_returns_to_latest_prompt(self):
        self.page.evaluate("terminalProbe.setWebgl(false)")
        self.wait_renderer("DOM")
        rows = self.screen.locator(".xterm-rows")
        oldest = self.screen.evaluate_handle("el => el.closest('[aria-hidden=\"false\"]')")
        self.addCleanup(oldest.dispose)
        for pty in range(1, 7):
            if pty == 6:
                self.assertTrue(oldest.evaluate("el => !!el.querySelector('.xterm-screen')"),
                                "first pane lost its renderer before the sixth pane opened")
                # The exit CSI starts while parked and ends after the slot changes owner.
                self.send(f"{CSI}?104")
            if pty > 1:
                self.page.get_by_title("新建标签", exact=True).click()
                self.wait_for("n => terminalProbe.ptys.length === n", f"pty_open {pty}", pty)
            self.send(f"MAIN-{pty}\r\n{OSC}133;C\a{CSI}?1049h{CSI}H{CSI}?25lTUI-{pty}", pty)
            self.assertEqual(self.mode(1049, pty), 1, f"PTY {pty} did not enter the TUI")
            expect(rows).to_contain_text(f"TUI-{pty}", timeout=TIMEOUT_MS)

        self.assertTrue(oldest.evaluate("el => el.isConnected && !el.querySelector('.xterm-screen')"),
                        "six panes opened but the first mounted pane was not evicted")
        self.assertEqual(self.page.locator("main .xterm-screen").count(), 5)
        prompt = "LATEST-PROMPT-ONE> "
        self.send(f"9l{CSI}?25h{OSC}133;D;0\a")
        self.send(f"{OSC}133;A\a{prompt}{OSC}133;B\a")
        self.page.get_by_role("tab").first.click()
        self.assertEqual(self.mode(1049), 2, "evicted PTY stayed on its alternate screen")
        self.assertEqual(self.mode(25), 1, "shell cursor stayed hidden after TUI exit")
        expect(rows).to_contain_text(prompt.rstrip(), timeout=TIMEOUT_MS)
        text = "\n".join(rows.locator(":scope > div").all_text_contents()).replace("\xa0", " ").rstrip()
        self.assertIn("MAIN-1", text, "main buffer snapshot was lost")
        self.assertNotIn("TUI-", text, "stale TUI survived on the main screen")
        self.assertTrue(text.endswith(prompt.rstrip()), f"latest visible line: {text[-120:]!r}")
        self.assertEqual(self.query(f"{CSI}6n", CPR)[1], len(prompt) + 1, "wrong shell prompt column")


if __name__ == "__main__":
    unittest.main(verbosity=2)
