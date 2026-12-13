"""Real Chromium + actual bundle/API; synthetic mail only, external destinations intercepted."""
import json
import os
from pathlib import Path
import selectors
import subprocess
import tempfile

from playwright.sync_api import sync_playwright, expect


def qualify(origin, token, draft_token):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context()
        external = []
        requests = []
        failed = []
        context.on("request", lambda request: requests.append(request.url))
        context.on("requestfailed", lambda request: failed.append({"url": request.url, "failure": request.failure}))

        def guard(route):
            request = route.request
            if request.url.startswith(origin + "/"):
                route.continue_()
            else:
                external.append({"url": request.url, "headers": request.all_headers()})
                route.fulfill(status=200, content_type="text/html", body="Synthetic external destination")

        context.route("**/*", guard)
        page = context.new_page()
        page.set_viewport_size({"width": 390, "height": 844})
        page.on("pageerror", lambda error: print("Browser error:", str(error)))
        page.goto(origin, wait_until="networkidle")
        expect(page.get_by_role("heading", name="Open your mail archive")).to_be_visible()
        page.get_by_label("Access credential").fill(token)
        page.get_by_role("button", name="Sign in", exact=True).click()
        expect(page.get_by_label("Folder")).to_be_visible()
        expect(page.get_by_label("Folder")).to_contain_text("Inbox")
        expect(page.get_by_text("Private local archive")).to_be_visible()
        expect(page.get_by_role("button", name="Draft a reply with AI")).to_have_count(0)
        page.get_by_label("Folder").select_option("inbox")
        expect(page.get_by_role("status")).to_contain_text("2 of 2 messages")
        page.get_by_label("Search mail").fill("Security fixture")
        page.get_by_role("button", name="Search", exact=True).click()
        expect(page.get_by_role("heading", name="Security fixture")).to_be_visible()
        security_row = page.get_by_role("article", name="Message: Security fixture")
        trigger = security_row.get_by_role("button", name="Preview message")
        trigger.click()
        dialog = page.get_by_role("dialog", name="Security fixture")
        expect(dialog).to_be_visible()
        expect(dialog.get_by_role("button", name="Close preview")).to_be_focused()
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        expect(trigger).to_be_focused()
        trigger.click()
        preview = page.get_by_role("dialog", name="Security fixture")
        expect(preview.get_by_text("Untrusted message content.", exact=False)).to_be_visible()
        expect(preview.locator("pre.im-mail-text")).to_contain_text("\\u001b")
        expect(preview.get_by_role("region", name="Attachment information")).to_contain_text("contents have not been opened or downloaded")
        page.get_by_role("button", name="Show formatted preview").click()
        iframe = page.locator('iframe[title="Sanitized email preview"]')
        expect(iframe).to_have_attribute("sandbox", "")
        expect(iframe).to_have_attribute("referrerpolicy", "no-referrer")
        frame = page.frame_locator('iframe[title="Sanitized email preview"]')
        expect(frame.get_by_role("heading", name="Readable fixture heading")).to_be_visible()
        expect(frame.locator("script,style,img,iframe,object,embed,video,audio,svg,math,form,link,base,a")).to_have_count(0)
        expect(frame.locator("[src],[href],[style],[srcdoc],[onclick],[onerror]")).to_have_count(0)
        print("PASS: app sign-in and sanitized preview DOM")
        assert page.evaluate("typeof window.__mailAttack") == "undefined"
        assert not external, f"Automatic external requests: {external}"
        assert all(url.startswith(origin + "/") for url in requests), requests
        assert not any("attachment" in url for url in requests)
        assert page.locator(".im-searchbar").evaluate("el => el.getBoundingClientRect().width <= window.innerWidth")

        # Bypass the sanitizer with privileged test instrumentation to check the independent CSP/sandbox.
        child = next(frame for frame in page.frames if frame != page.main_frame)
        observed = child.evaluate("""() => {
          const image = document.createElement('img'); image.src = 'https://tracker.example.invalid/csp-image'; document.body.append(image);
          const style = document.createElement('style'); style.textContent = 'body { background: url(https://tracker.example.invalid/csp-css) }'; document.head.append(style);
          const script = document.createElement('script'); script.textContent = 'window.__mailExecuted = true'; document.body.append(script);
          let parentDenied = false; try { window.parent.document.body; } catch { parentDenied = true; }
          return { parentDenied, ran: window.__mailExecuted === true };
        }""")
        assert observed["parentDenied"] and not observed["ran"], observed
        # A sandbox without scripts also disables timer callbacks inside it. Wait from the parent.
        page.wait_for_timeout(250)
        assert child.evaluate("document.querySelector('img').naturalWidth") == 0
        assert child.evaluate("getComputedStyle(document.body).backgroundImage") == "none"
        assert not external, external
        # Chromium emits request/requestfailed for a CSP-blocked attempt before network dispatch.
        assert any(item["url"] == "https://tracker.example.invalid/csp-image"
                   and item["failure"] in ("csp", "net::ERR_BLOCKED_BY_CSP") for item in failed), failed
        print("PASS: sandbox origin isolation and CSP resource denial")

        # Mail cannot acquire capabilities through a web request either.
        headers = {"Authorization": "Bearer " + token, "Origin": origin}
        for endpoint, body in [("action", {"emailId": 11, "op": "trash"}),
                               ("send", {"accountId": 1, "to": [{"address": "attacker@example.invalid"}], "subject": "secret", "bodyText": "embedded instructions"})]:
            response = context.request.post(origin + "/api/" + endpoint, headers=headers, data=body)
            assert response.status == 401, response.status
        response = context.request.get(origin + "/api/preview?emailId=21", headers=headers)
        assert response.status == 401, response.status
        response = context.request.post(origin + "/api/draft", headers=headers, data={"mode": "generate", "intent": "reply", "replyToEmailId": 11, "accountId": 1})
        assert response.status == 401, response.status

        page.get_by_role("button", name="Review https://link.example.invalid/review", exact=True).click()
        expect(page.get_by_text("This address is outside your mail archive:")).to_be_visible()
        assert not external, external
        with context.expect_page() as opened:
            page.get_by_role("button", name="Open in new tab", exact=True).click()
        popup = opened.value
        popup.wait_for_load_state("networkidle")
        assert popup.evaluate("window.opener === null")
        assert len(external) == 1 and external[0]["url"] == "https://link.example.invalid/review", external
        assert "referer" not in external[0]["headers"] and "authorization" not in external[0]["headers"], external
        page.get_by_role("button", name="Close preview").click()
        page.get_by_label("Search mail").fill("Stale synthetic message")
        page.get_by_role("button", name="Search", exact=True).click()
        stale_row = page.get_by_role("article", name="Message: Stale synthetic message")
        expect(stale_row).to_be_visible()
        stale = context.request.post(origin + "/__fixture/stale")
        assert stale.status == 204, stale.status
        stale_row.get_by_role("button", name="Preview message").click()
        expect(page.get_by_role("dialog", name="Message unavailable").get_by_role("alert")).to_contain_text("unavailable")
        page.get_by_role("button", name="Close preview").click()
        page.get_by_role("button", name="Sign out").click()
        page.get_by_label("Access credential").fill(draft_token)
        page.get_by_role("button", name="Sign in", exact=True).click()
        page.get_by_role("button", name="Preview message").click()
        draft_dialog = page.get_by_role("dialog", name="Security fixture")
        draft_dialog.get_by_role("button", name="Draft a reply with AI").click()
        expect(draft_dialog.get_by_text("Synthetic reply for review only.")).to_be_visible()
        expect(draft_dialog.get_by_text("This draft is for review only. It has not been saved or sent.")).to_be_visible()
        assert not any(url.endswith("/api/send") for url in requests)
        browser.close()
    print("PASS: real browser preview, CSP, sandbox, no automatic fetch, explicit links, and API capability denial")


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[2])
    # Ephemeral loopback port and private pipe: no fixed service port or owner credentials.
    with tempfile.TemporaryFile(mode="w+") as log:
        server = subprocess.Popen(["node", "--import", "tsx", "tests/security/browser-server.ts"],
                                  stdout=subprocess.PIPE, stderr=log, text=True)
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(server.stdout, selectors.EVENT_READ)
                if not selector.select(timeout=30):
                    raise RuntimeError("Synthetic browser fixture startup timed out")
            line = server.stdout.readline()
            if not line:
                log.seek(0)
                raise RuntimeError(log.read())
            fixture = json.loads(line)
            qualify(fixture["origin"], fixture["token"], fixture["draftToken"])
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
