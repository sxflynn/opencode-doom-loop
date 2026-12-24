#!/usr/bin/env python3
"""OpenAI-compatible fake inference + real OpenCode interruption check (stdlib only)."""
import argparse
import base64
import functools
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

PROMPT = "Doom-loop integration test. Please respond."
WORDS = ("I'm ", "ending ", "my ", "response. ")
REPEATS = 20
FINISHED = "SIMULATOR_FINISHED"
RECOVERED = "SIMULATOR_RECOVERED"
RECOVERY_NOTE = (
    "Continue the user’s original task from the progress already made. "
    "Your last response was interrupted after it repeated itself. "
    "Take the next concrete step that advances the task. "
    "If the task is complete or you’re blocked, briefly report the result or blocker and stop."
)


def frame(delta, finish=None):
    chunk = {"id": "chatcmpl-simulator", "object": "chat.completion.chunk",
             "created": 0, "model": "loop", "choices": [
                 {"index": 0, "delta": delta, "finish_reason": finish}]}
    return ("data: " + json.dumps(chunk) + "\n\n").encode()


def stream(channel, loop=True):
    yield frame({"role": "assistant", "content": ""})
    if loop:
        for word in WORDS * REPEATS:
            yield frame({channel: word})
    yield frame({"content": FINISHED if loop else RECOVERED})
    yield frame({}, "stop")
    yield b"data: [DONE]\n\n"


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path != "/v1/models":
            self.send_error(404)
            return
        body = json.dumps({"object": "list", "data": [
            {"id": "loop", "object": "model", "created": 0, "owned_by": "simulator"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if body.get("model") != "loop" or body.get("stream") is not True:
            self.send_error(400, "Expected model=loop and stream=true")
            return
        with self.server.lock:
            number = len(self.server.requests) + 1
            request = {"messages": body.get("messages", []), "result": None}
            self.server.requests.append(request)
        loop = self.server.mode != "recover" or number == 1
        print(f"[simulator] request #{number}: POST {self.path} model=loop stream=true ({'loop' if loop else 'normal'})", flush=True)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        sent = 0
        try:
            for chunk in stream(self.server.channel, loop):
                self.wfile.write(chunk)
                self.wfile.flush()
                sent += 1
                time.sleep(0.1)
        except (BrokenPipeError, ConnectionResetError):
            result = "disconnected"
        else:
            result = "finished"
        with self.server.lock:
            request["result"] = result
            self.server.results.append(result)
        print(f"[simulator] request #{number} {result} after {sent} SSE frames", flush=True)


def verify(server, control):
    root = Path(tempfile.mkdtemp(prefix="doom-loop-check-"))
    project = root / "project"
    project.mkdir()
    env = os.environ.copy()
    for name in ("CONFIG", "DATA", "STATE", "CACHE"):
        location = root / name.lower()
        location.mkdir()
        env[f"XDG_{name}_HOME"] = str(location)
    config = {"model": "simulator/loop", "providers": {"simulator": {
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": "fake"},
        "models": {"loop": {"name": "Deterministic loop", "limit": {"context": 32768, "output": 4096}}},
    }}, "plugins": [] if control else [{"package": str(Path(__file__).resolve().parents[1]),
                                          "options": {"autoResume": server.mode in ("recover", "repeat")}}]}
    (project / "opencode.json").write_text(json.dumps(config, indent=2))
    if server.mode in ("recover", "repeat"):
        return verify_recovery(server, root, project, env)
    log = root / "cli.log"
    print(f"[check] {'control (no plugin)' if control else 'plugin enabled'}; logs: {root}", flush=True)
    command = ["opencode", "run", "--standalone", "--print-logs", "--thinking",
               "--model", "simulator/loop", "--title", "Doom-loop integration check", PROMPT]
    with log.open("w") as output:
        process = subprocess.Popen(command, cwd=project, env=env, stdin=subprocess.DEVNULL,
                                   stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            process.wait(timeout=60)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=5)
            raise RuntimeError(f"OpenCode timed out; see {log}")
    # Give the server time to observe the closed connection after cancellation.
    deadline = time.monotonic() + 3
    while not server.results and time.monotonic() < deadline:
        time.sleep(0.1)
    output = log.read_text(errors="replace")
    print(output[-8000:])
    stopped = "[doom-loop-text] stopped" in output
    result = server.results[:]
    if control:
        passed = result == ["finished"] and FINISHED in output and not stopped and process.returncode == 0
    else:
        passed = result == ["disconnected"] and stopped and FINISHED not in output
    print(f"[check] {'PASS' if passed else 'FAIL'}; provider={result}, plugin_stopped={stopped}, cli_exit={process.returncode}")
    return passed


def api(base, path, body=None, *, password):
    auth = base64.b64encode(f"opencode:{password}".encode()).decode()
    request = urllib.request.Request(base + path,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", "Authorization": f"Basic {auth}"})
    # The server is always loopback; do not send its credentials through an HTTP proxy.
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=10) as response:
        return json.load(response)["data"]


def verify_recovery(server, root, project, env):
    """Keep the real server alive across interruption; submit exactly one user prompt."""
    log = root / "server.log"
    password = secrets.token_urlsafe(32)
    env = {**env, "OPENCODE_PASSWORD": password, "OPENCODE_SERVER_PASSWORD": password}
    print(f"[check] automatic recovery ({server.mode}); logs: {root}", flush=True)
    with log.open("w") as output:
        process = subprocess.Popen(["opencode", "serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"],
                                   cwd=project, env=env, stdin=subprocess.DEVNULL,
                                   stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and process.poll() is None:
                if match := re.search(r"server listening on (http://127\.0\.0\.1:\d+)", log.read_text(errors="replace")):
                    base = match[1]
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError(f"OpenCode server did not start; see {log}")
            call = functools.partial(api, base, password=password)
            session = call("/api/session", {"title": "Doom-loop recovery check", "agent": "build",
                         "model": {"providerID": "simulator", "id": "loop"}, "location": {"directory": str(project)}})
            path = "/api/session/" + session["id"]
            print(f"[check] session={session['id']}; submitting exactly one user prompt", flush=True)
            user = call(path + "/prompt", {"text": PROMPT})
            expected = ["disconnected", "finished" if server.mode == "recover" else "disconnected"]
            outcome = "succeeded" if server.mode == "recover" else "interrupted"
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline and process.poll() is None:
                messages = call(path + "/message?order=asc&limit=100")
                info = call(path)
                with server.lock:
                    results = [request["result"] for request in server.requests]
                assistants = [m for m in messages if m["type"] == "assistant"]
                if len(results) > 2 or (results == expected and len(assistants) == 2 and
                                          info.get("outcome") == outcome and assistants[-1].get("time", {}).get("completed")):
                    break
                time.sleep(0.2)
            # Give erroneous extra recovery attempts a chance to issue a third request.
            time.sleep(1)
            messages = call(path + "/message?order=asc&limit=100")
            info = call(path)
            with server.lock:
                results = [request["result"] for request in server.requests]
                second = json.dumps(server.requests[1]["messages"], ensure_ascii=False) if len(server.requests) > 1 else ""
            users = [m for m in messages if m["type"] == "user"]
            notes = [m for m in messages if m["type"] == "synthetic"]
            assistants = [m for m in messages if m["type"] == "assistant"]
            original_context = PROMPT in second
            recovery_context = RECOVERY_NOTE in second
            note_matches = len(notes) == 1 and notes[0].get("metadata", {}).get("promptID") == user["id"]
            final = assistants[-1] if assistants else {}
            completion = final.get("finish") == "stop" and RECOVERED in json.dumps(final.get("content", []))
            interrupted_twice = final.get("error", {}).get("type") == "aborted"
            output_text = log.read_text(errors="replace")
            stops = output_text.count("[doom-loop-text] stopped")
            passed = (results == expected and len(users) == 1 and users[0]["id"] == user["id"] and
                      note_matches and len(assistants) == 2 and original_context and recovery_context and
                      assistants[0].get("error", {}).get("type") == "aborted" and info.get("outcome") == outcome and
                      ((completion and stops == 1) if server.mode == "recover" else (interrupted_twice and stops == 2)))
            for line in output_text.splitlines():
                if "[doom-loop-text]" in line:
                    print(line)
            print(f"[check] {'PASS' if passed else 'FAIL'}; provider={results}, users={len(users)}, synthetic={len(notes)}, "
                  f"assistants={len(assistants)}, original_context={original_context}, recovery_context={recovery_context}, "
                  f"note_matches={note_matches}, completion={completion}, outcome={info.get('outcome')}, stops={stops}")
            return passed
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--control", action="store_true", help="run OpenCode without the plugin")
    modes.add_argument("--recover", action="store_true", help="loop once, then return a normal response")
    modes.add_argument("--repeat", action="store_true", help="loop again after recovery; verify there is no third request")
    parser.add_argument("--channel", choices=("reasoning_content", "content"), default="reasoning_content")
    parser.add_argument("--serve", action="store_true", help="serve the fake API without launching OpenCode")
    parser.add_argument("--port", type=int, default=0, help="listen on this loopback port (default: automatic)")
    args = parser.parse_args()
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError as error:
        print(f"[check] BLOCKED: cannot bind the fake API to loopback: {error}", file=sys.stderr)
        return 1
    with server:
        server.channel = args.channel
        server.results = []
        server.requests = []
        server.lock = threading.Lock()
        server.mode = "recover" if args.recover else "repeat" if args.repeat else "stop"
        print(f"[simulator] http://127.0.0.1:{server.server_port}/v1", flush=True)
        if args.serve:
            server.serve_forever()
            return 0
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            return 0 if verify(server, args.control) else 1
        finally:
            server.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
