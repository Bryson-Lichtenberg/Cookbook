#!/usr/bin/env python3
"""Scripted CoreS3 stand-in for the Chef realtime WebRTC path.

Speaks synthesized WAVs into an aiortc peer. It does not open serial ports,
does not talk to a physical CoreS3, and does not play audio on this machine.
The device token is read from CHEF_DEVICE_TOKEN and is never printed.
"""

from __future__ import annotations

import argparse
import array
import asyncio
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from fractions import Fraction

from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCRtpSender, RTCSessionDescription
from aiortc.mediastreams import MediaStreamError, MediaStreamTrack
from av import AudioFrame, AudioResampler

RATE = 48000
FRAME = 960
AUDIO_ON = 0.01
AUDIO_OFF = 0.006
HARD_CAP_S = 120
# Scenario end labels stay in the trace. The companion only accepts firmware reason tokens.
DEVICE_REASONS = {"spoken_goodbye": "spoken_goodbye", "silence": "idle", "harness_timeout": "stale"}

ALIASES = {
    "response.done": ("response_done",),
    "input_audio_buffer.speech_started": ("speech_started",),
}


def scrub(text: str) -> str:
    token = os.environ.get("CHEF_DEVICE_TOKEN", "")
    if token:
        text = text.replace(token, "[redacted]")
    text = re.sub(r"sk-[A-Za-z0-9_-]{8,}", "[redacted]", text)
    text = re.sub(r"(?i)bearer\s+\S+", "Bearer [redacted]", text)
    return text


def log(message: str) -> None:
    print(f"softdevice {scrub(message)}", file=sys.stderr, flush=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def post_bytes(url: str, payload: bytes, headers: dict[str, str], timeout: float) -> tuple[int, str]:
    request = urllib.request.Request(url, data=payload, method="POST", headers=headers)
    try:
        with OPENER.open(request, timeout=timeout) as response:
            body = response.read(200_000).decode("utf-8", "replace")
            return int(response.status), body
    except urllib.error.HTTPError as err:
        body = err.read(20_000).decode("utf-8", "replace")
        return int(err.code), body


def candidate_summary(sdp: str) -> str:
    counts: dict[str, int] = {}
    for line in sdp.splitlines():
        if not line.startswith("a=candidate:"):
            continue
        parts = line.split()
        kind = parts[7] if len(parts) > 7 else "other"
        counts[kind] = counts.get(kind, 0) + 1
    if not counts:
        return "none"
    return ",".join(f"{key}={value}" for key, value in sorted(counts.items()))


def load_wav(path: str) -> array.array:
    with wave.open(path, "rb") as handle:
        channels = handle.getnchannels()
        width = handle.getsampwidth()
        rate = handle.getframerate()
        raw = handle.readframes(handle.getnframes())
    if channels != 1 or width != 2 or rate != RATE:
        raise RuntimeError("expected a 48 kHz mono s16 wav")
    samples = array.array("h")
    samples.frombytes(raw)
    fade(samples, 240)
    return samples


def fade(samples: array.array, count: int) -> None:
    span = min(count, len(samples) // 2)
    for index in range(span):
        gain = index / span
        samples[index] = int(samples[index] * gain)
        samples[-1 - index] = int(samples[-1 - index] * gain)


def chirp() -> array.array:
    count = int(0.150 * RATE)
    amplitude = 32767 * (10 ** (-12 / 20))
    edge = int(0.005 * RATE)
    duration = count / RATE
    samples = array.array("h")
    for index in range(count):
        t = index / RATE
        phase = 2 * math.pi * (660 * t + (990 - 660) * t * t / (2 * duration))
        envelope = 1.0
        if index < edge:
            envelope = index / edge
        elif index > count - edge:
            envelope = max(0.0, (count - index) / edge)
        value = int(amplitude * envelope * math.sin(phase))
        samples.append(max(-32768, min(32767, value)))
    return samples


def rms_of(samples: array.array) -> float:
    if not samples:
        return 0.0
    total = 0
    for sample in samples:
        total += sample * sample
    return math.sqrt(total / len(samples)) / 32768.0


def cap_text(value: object, limit: int = 2000) -> str:
    if not isinstance(value, str):
        return ""
    return scrub(value)[:limit]


class Bus:
    def __init__(self) -> None:
        self.events: list[dict] = []
        self.marks: list[dict] = []
        self._waiters: list[tuple[str, asyncio.Future]] = []

    def add(self, event: dict) -> None:
        self.events.append(event)
        kinds = [str(event.get("type") or "")]
        kinds.extend(ALIASES.get(kinds[0], ()))
        for call in event.get("functionCalls") or []:
            name = call.get("name")
            if isinstance(name, str) and name:
                kinds.append(f"function_call:{name}")
        self._wake(kinds, event)

    def mark(self, kind: str, t: float) -> None:
        item = {"t": round(t, 4), "type": kind}
        self.marks.append(item)
        self._wake([kind], item)

    async def wait(self, kind: str, timeout: float) -> dict | None:
        loop = asyncio.get_running_loop()
        future: asyncio.Future = loop.create_future()
        self._waiters.append((kind, future))
        try:
            result = await asyncio.wait_for(future, timeout)
        except TimeoutError:
            return None
        finally:
            self._waiters = [(name, item) for name, item in self._waiters if item is not future]
        return result if isinstance(result, dict) else None

    def _wake(self, kinds: list[str], item: dict) -> None:
        wanted = set(kinds)
        for kind, future in self._waiters:
            if kind in wanted and not future.done():
                future.set_result(item)


class Meter:
    def __init__(self, bus: Bus) -> None:
        self.bus = bus
        self.flowing = False
        self.above = 0
        self.below = 0
        self.rise = 0.0

    def feed(self, t: float, rms: float, stale: bool) -> None:
        if self.flowing:
            if rms < AUDIO_OFF:
                self.below += 1
                if self.below >= 45:
                    self.stop(t)
            else:
                self.below = 0
            return
        if rms >= AUDIO_ON and not stale:
            if self.above == 0:
                self.rise = t
            self.above += 1
            if self.above >= 3:
                self.flowing = True
                self.below = 0
                self.bus.mark("assistant_audio_start", self.rise)
        else:
            self.above = 0

    def stop(self, t: float) -> None:
        if not self.flowing:
            return
        self.flowing = False
        self.above = 0
        self.below = 0
        self.bus.mark("assistant_audio_end", t)


class ScriptedMic(MediaStreamTrack):
    kind = "audio"

    def __init__(self) -> None:
        super().__init__()
        self._speech: array.array | None = None
        self._pos = 0
        self._future: asyncio.Future | None = None
        self._mix: array.array | None = None
        self._mix_pos = 0

    def queue_mix(self, samples: array.array) -> None:
        self._mix = samples
        self._mix_pos = 0

    def start_speech(self, samples: array.array) -> asyncio.Future:
        future: asyncio.Future = asyncio.get_running_loop().create_future()
        self._speech = samples
        self._pos = 0
        self._future = future
        return future

    def cancel_speech(self) -> None:
        future = self._future
        self._speech = None
        self._future = None
        self._pos = 0
        if future and not future.done():
            future.cancel()

    async def recv(self) -> AudioFrame:
        if self.readyState != "live":
            raise MediaStreamError
        if hasattr(self, "_timestamp"):
            self._timestamp += FRAME
            wait = self._start + (self._timestamp / RATE) - time.time()
            if wait > 0:
                await asyncio.sleep(wait)
        else:
            self._start = time.time()
            self._timestamp = 0
        frame = AudioFrame(format="s16", layout="mono", samples=FRAME)
        frame.planes[0].update(self._fill().tobytes())
        frame.pts = self._timestamp
        frame.sample_rate = RATE
        frame.time_base = Fraction(1, RATE)
        return frame

    def _fill(self) -> array.array:
        out = array.array("h", [0] * FRAME)
        speech = self._speech
        if speech is not None:
            take = min(FRAME, len(speech) - self._pos)
            for index in range(max(0, take)):
                out[index] = speech[self._pos + index]
            self._pos += max(0, take)
            if self._pos >= len(speech):
                future = self._future
                self._speech = None
                self._future = None
                if future and not future.done():
                    future.set_result(None)
        mix = self._mix
        if mix is not None and self._mix_pos < len(mix):
            take = min(FRAME, len(mix) - self._mix_pos)
            for index in range(take):
                mixed = int(out[index]) + int(mix[self._mix_pos + index])
                out[index] = max(-32768, min(32767, mixed))
            self._mix_pos += take
        return out


def response_id_of(event: dict) -> str | None:
    direct = event.get("response_id")
    if isinstance(direct, str) and direct:
        return direct
    response = event.get("response")
    if isinstance(response, dict) and isinstance(response.get("id"), str):
        return response["id"]
    return None


def normalize(event: dict, t: float, calls: dict[str, str]) -> dict:
    event_type = str(event.get("type") or "unknown")
    out: dict = {"t": round(t, 4), "type": event_type}
    response_id = response_id_of(event)
    if response_id:
        out["responseId"] = response_id
    response = event.get("response") if isinstance(event.get("response"), dict) else {}
    status = response.get("status") if isinstance(response, dict) else None
    if not isinstance(status, str):
        status = event.get("status") if isinstance(event.get("status"), str) else None
    if isinstance(status, str):
        out["status"] = status
    details = response.get("status_details") if isinstance(response, dict) else None
    if isinstance(details, dict):
        reason = details.get("reason") if isinstance(details.get("reason"), str) else ""
        out["statusDetails"] = {"type": str(details.get("type") or "")[:80], "reason": scrub(reason)[:200]}
    item_ids: list[str] = []
    for key in ("item_id",):
        if isinstance(event.get(key), str):
            item_ids.append(event[key])
    item = event.get("item") if isinstance(event.get("item"), dict) else None
    if item and isinstance(item.get("id"), str):
        item_ids.append(item["id"])
    function_calls: list[dict] = []
    if event_type == "response.function_call_arguments.done":
        name = event.get("name") if isinstance(event.get("name"), str) else ""
        call_id = event.get("call_id") if isinstance(event.get("call_id"), str) else ""
        arguments = event.get("arguments") if isinstance(event.get("arguments"), str) else ""
        if name:
            function_calls.append({"name": name, "callId": call_id, "arguments": arguments[:2000]})
            if call_id:
                calls[call_id] = name
    output = response.get("output") if isinstance(response, dict) else None
    assistant_text: list[str] = []
    if isinstance(output, list):
        for entry in output:
            if not isinstance(entry, dict):
                continue
            if isinstance(entry.get("id"), str):
                item_ids.append(entry["id"])
            if entry.get("type") == "function_call" and isinstance(entry.get("name"), str):
                call_id = entry.get("call_id") if isinstance(entry.get("call_id"), str) else ""
                arguments = entry.get("arguments") if isinstance(entry.get("arguments"), str) else ""
                function_calls.append({"name": entry["name"], "callId": call_id, "arguments": arguments[:2000]})
                if call_id:
                    calls[call_id] = entry["name"]
            if entry.get("type") == "message" and isinstance(entry.get("content"), list):
                for part in entry["content"]:
                    if isinstance(part, dict) and isinstance(part.get("transcript"), str) and part["transcript"].strip():
                        assistant_text.append(part["transcript"].strip())
    if item and item.get("type") == "function_call_output":
        call_id = item.get("call_id") if isinstance(item.get("call_id"), str) else ""
        out["itemType"] = "function_call_output"
        out["callId"] = call_id
        out["name"] = calls.get(call_id, "")
        if isinstance(item.get("output"), str):
            out["transcript"] = cap_text(item["output"])
    if function_calls:
        out["functionCalls"] = function_calls
    if item_ids:
        out["itemIds"] = item_ids[:12]
    if event_type == "conversation.item.input_audio_transcription.completed":
        out["role"] = "user"
        out["transcript"] = cap_text(event.get("transcript"))
    elif event_type == "response.done" and assistant_text:
        out["role"] = "assistant"
        out["transcript"] = cap_text("\n".join(assistant_text))
    elif "transcript" in event_type and event_type.endswith(".done"):
        text = event.get("transcript")
        if isinstance(text, str) and text.strip():
            out["role"] = "assistant"
            out["transcript"] = cap_text(text)
    if "audio" in event_type or event_type.startswith("output_audio_buffer."):
        out["audio"] = True
    error = event.get("error")
    if isinstance(error, dict):
        code = error.get("code") or error.get("type") or ""
        message = error.get("message") or ""
        out["errorCode"] = str(code)[:80]
        out["errorMessage"] = cap_text(message, 400)
    if event_type == "response.done" and isinstance(response, dict) and isinstance(response.get("usage"), dict):
        out["usage"] = numeric_tree(response["usage"])
    return out


def numeric_tree(value: object, depth: int = 0) -> object | None:
    if depth > 4:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, dict):
        kept = {}
        for key, item in value.items():
            child = numeric_tree(item, depth + 1)
            if child is not None:
                kept[str(key)[:80]] = child
        return kept or None
    return None


class SoftDevice:
    def __init__(self, url: str, session: str, script: dict, out_path: str) -> None:
        self.url = url
        self.session = session
        self.script = script
        self.out_path = out_path
        self.chime = bool(script.get("chime"))
        self.steps = script.get("steps") if isinstance(script.get("steps"), list) else []
        self.t0 = time.monotonic()
        self.pc: RTCPeerConnection | None = None
        self.mic = ScriptedMic()
        self.bus = Bus()
        self.meter = Meter(self.bus)
        self.audio: list[dict] = []
        self.user_speech: list[dict] = []
        self.flushes: list[float] = []
        self.script_timeouts: list[dict] = []
        self.notes: list[str] = []
        self.calls: dict[str, str] = {}
        self.ready_at: float | None = None
        self.http_status: int | None = None
        self.end_status: int | None = None
        self.end_posted = False
        self.end_reason: str | None = None
        self.unexpected_close = False
        self.abrupt = False
        self.stopping = False
        self.timed_out = False
        self.finished = False
        self.error: str | None = None
        self.max_rms = 0.0
        self.stale_until = -1.0
        self.fail: asyncio.Event | None = None
        self._script_task: asyncio.Task | None = None
        self._audio_task: asyncio.Task | None = None

    def now(self) -> float:
        return time.monotonic() - self.t0

    async def run(self) -> None:
        self.fail = asyncio.Event()
        try:
            await self.connect()
            self._script_task = asyncio.create_task(self.play_script())
            assert self.fail is not None
            fail_task = asyncio.create_task(self.fail.wait())
            done, pending = await asyncio.wait({self._script_task, fail_task}, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            if self._script_task in done:
                error = self._script_task.exception()
                if error and not isinstance(error, asyncio.CancelledError):
                    raise error
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 - the trace must record a scrubbed failure
            self.error = scrub(str(err))[:400]
            self.notes.append(self.error)

    async def connect(self) -> None:
        self.pc = RTCPeerConnection(RTCConfiguration(iceServers=[RTCIceServer(urls="stun:stun.l.google.com:19302")]))
        transceiver = self.pc.addTransceiver(self.mic, direction="sendrecv")
        capabilities = RTCRtpSender.getCapabilities("audio")
        if capabilities is not None:
            opus = [codec for codec in capabilities.codecs if codec.mimeType.lower() == "audio/opus"]
            if opus:
                transceiver.setCodecPreferences(opus)
        channel = self.pc.createDataChannel("oai-events")

        @channel.on("open")
        def on_open() -> None:
            self.ready_at = round(self.now(), 4)
            self.bus.mark("ready", self.ready_at)
            if self.chime:
                self.mic.queue_mix(chirp())
                self.notes.append("chime")
            log("ready")

        @channel.on("message")
        def on_message(message: object) -> None:
            self.on_message(message)

        @channel.on("close")
        def on_close() -> None:
            if not self.stopping:
                self.unexpected_close = True
                self.notes.append("datachannel closed")

        @self.pc.on("track")
        def on_track(track) -> None:  # noqa: ANN001
            if track.kind == "audio":
                self._audio_task = asyncio.ensure_future(self.consume_audio(track))

        @self.pc.on("connectionstatechange")
        def on_state() -> None:
            assert self.pc is not None
            state = self.pc.connectionState
            self.notes.append(f"pc {state}")
            if state == "failed" and not self.stopping and self.fail and not self.fail.is_set():
                self.unexpected_close = True
                self.fail.set()

        ice_done = asyncio.Event()

        @self.pc.on("icegatheringstatechange")
        def on_gather() -> None:
            assert self.pc is not None
            if self.pc.iceGatheringState == "complete":
                ice_done.set()

        offer = await self.pc.createOffer()
        await self.pc.setLocalDescription(offer)
        if self.pc.iceGatheringState != "complete":
            try:
                await asyncio.wait_for(ice_done.wait(), 8)
            except TimeoutError:
                self.notes.append(f"ice {self.pc.iceGatheringState}")
        assert self.pc.localDescription is not None
        sdp = self.pc.localDescription.sdp
        self.notes.append(f"offer {len(sdp)} {candidate_summary(sdp)}")
        token = os.environ.get("CHEF_DEVICE_TOKEN", "")
        status, body = await asyncio.to_thread(
            post_bytes,
            self.url,
            sdp.encode("utf-8"),
            {
                "Content-Type": "application/sdp",
                "Authorization": f"Bearer {token}",
                "X-Chef-Model": "gpt-realtime-2.1",
                "X-Chef-Session": self.session,
            },
            25,
        )
        self.http_status = status
        log(f"posted {status}")
        if status == 429:
            self.error = "rate limited"
            raise RuntimeError("call failed (429)")
        if status != 201 or not body.startswith("v=0"):
            raise RuntimeError(scrub(f"call failed ({status}) {body[:160]}"))
        await self.pc.setRemoteDescription(RTCSessionDescription(sdp=body, type="answer"))
        self.notes.append(f"answer {len(body)}")

    def on_message(self, message: object) -> None:
        if isinstance(message, bytes):
            try:
                message = message.decode("utf-8")
            except UnicodeDecodeError:
                self.bus.add({"t": round(self.now(), 4), "type": "binary"})
                return
        if not isinstance(message, str):
            return
        try:
            payload = json.loads(message)
        except json.JSONDecodeError:
            self.bus.add({"t": round(self.now(), 4), "type": "unparsed"})
            return
        if not isinstance(payload, dict):
            return
        event = normalize(payload, self.now(), self.calls)
        self.bus.add(event)
        event_type = str(event.get("type") or "")
        if event_type == "input_audio_buffer.speech_started":
            self.on_server_speech()
        if event_type in {"error", "response.created", "response.done", "input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped", "output_audio_buffer.cleared"}:
            status = f" {event['status']}" if isinstance(event.get("status"), str) else ""
            log(f"{event_type}{status}")
        for call in event.get("functionCalls") or []:
            name = call.get("name")
            if isinstance(name, str):
                log(f"tool {name}")

    def on_server_speech(self) -> None:
        if not self.meter.flowing:
            return
        t = self.now()
        self.meter.stop(t)
        self.flushes.append(round(t, 4))
        self.stale_until = t + 0.300
        self.notes.append("local flush")

    async def consume_audio(self, track) -> None:  # noqa: ANN001
        resampler = AudioResampler(format="s16", layout="mono", rate=RATE, frame_size=FRAME)
        try:
            while True:
                frame = await track.recv()
                for item in resampler.resample(frame):
                    raw = bytes(item.planes[0])
                    if len(raw) % 2:
                        raw = raw[:-1]
                    samples = array.array("h")
                    samples.frombytes(raw)
                    level = rms_of(samples)
                    received = self.now()
                    stale = received < self.stale_until
                    if len(self.audio) < 8000:
                        self.audio.append({"t": round(received, 4), "rms": round(level, 5), "stale": stale})
                    if level > self.max_rms:
                        self.max_rms = level
                    self.meter.feed(received, level, stale)
        except MediaStreamError:
            return
        except Exception as err:  # noqa: BLE001
            self.notes.append(scrub(f"audio {err}")[:200])

    async def play_script(self) -> None:
        for step in self.steps:
            if not isinstance(step, dict):
                continue
            op = step.get("op")
            if op == "wait_ready":
                await self.wait_mark("ready", float(step.get("timeout_ms") or 20000))
            elif op == "say":
                await self.say_file(str(step.get("file") or ""), str(step.get("text") or ""))
            elif op == "silence_ms":
                await asyncio.sleep(max(0, float(step.get("n") or 0)) / 1000)
            elif op == "wait_for":
                await self.wait_mark(str(step.get("event") or ""), float(step.get("timeout_ms") or 1000))
            elif op == "wait_ms":
                await asyncio.sleep(max(0, float(step.get("n") or 0)) / 1000)
            elif op == "say_when":
                found = await self.wait_mark(str(step.get("event") or ""), float(step.get("timeout_ms") or 30000))
                if found is not None:
                    await asyncio.sleep(max(0, float(step.get("delay_ms") or 0)) / 1000)
                    await self.say_file(str(step.get("file") or ""), str(step.get("text") or ""))
            elif op == "close_abruptly":
                self.abrupt = True
                self.end_reason = "abrupt"
                self.stopping = True
                if self.pc is not None:
                    await self.pc.close()
                log("abrupt")
                return
            elif op == "end":
                self.end_reason = str(step.get("reason") or "completed")
                return
            else:
                self.notes.append(f"unknown step {op}")
        if not self.end_reason:
            self.end_reason = "completed"

    async def wait_mark(self, kind: str, timeout_ms: float) -> dict | None:
        if kind == "assistant_audio_end":
            return await self.wait_audio_quiet(timeout_ms)
        found = await self.bus.wait(kind, max(0.05, timeout_ms / 1000))
        if found is None:
            self.script_timeouts.append({"event": kind, "t": round(self.now(), 4)})
            self.notes.append(f"timeout {kind}")
        return found

    async def wait_audio_quiet(self, timeout_ms: float) -> dict | None:
        """Wait until assistant audio ends and no follow-up starts.

        A tool round can speak, go quiet, then speak the real answer several
        seconds later. A short gap inside one sentence is not the end.
        """
        deadline = time.monotonic() + max(0.05, timeout_ms / 1000)
        last: dict | None = None
        for _ in range(4):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            found = await self.bus.wait("assistant_audio_end", remaining)
            if found is None:
                if last is None:
                    self.script_timeouts.append({"event": "assistant_audio_end", "t": round(self.now(), 4)})
                    self.notes.append("timeout assistant_audio_end")
                return last
            last = found
            grace = min(8.0, deadline - time.monotonic())
            if grace <= 0:
                return last
            follow = await self.bus.wait("assistant_audio_start", grace)
            if follow is None:
                return last
        return last

    async def say_file(self, path: str, text: str) -> None:
        if not path:
            self.notes.append("missing speech file")
            return
        samples = load_wav(path)
        start = self.now()
        future = self.mic.start_speech(samples)
        try:
            await asyncio.wait_for(asyncio.shield(future), len(samples) / RATE + 5)
        except TimeoutError:
            self.mic.cancel_speech()
            self.notes.append("playback stalled")
        self.user_speech.append({"start": round(start, 4), "end": round(self.now(), 4), "text": text[:500]})
        log("said")

    async def finish(self) -> None:
        if self.finished:
            return
        self.finished = True
        self.stopping = True
        reason = self.end_reason or ("harness_timeout" if self.timed_out else "completed")
        if self.abrupt:
            reason = "abrupt"
        self.end_reason = reason
        # Same order as the firmware: stop WebRTC, then report.
        if self.pc is not None and self.pc.connectionState != "closed":
            try:
                await self.pc.close()
            except Exception as err:  # noqa: BLE001
                self.notes.append(scrub(str(err))[:160])
        if not self.abrupt and self.http_status == 201:
            await self.post_end(DEVICE_REASONS.get(reason, "console_stop"))
        if self._audio_task and not self._audio_task.done():
            self._audio_task.cancel()
        self.write()
        log(f"done {reason}")

    async def post_end(self, reason: str) -> None:
        token = os.environ.get("CHEF_DEVICE_TOKEN", "")
        payload = {
            "session": self.session,
            "reason": reason,
            "durationMs": int(self.now() * 1000),
            "readyMs": None if self.ready_at is None else int(self.ready_at * 1000),
            "flushes": len(self.flushes),
        }
        target = self.url.rstrip("/")
        if not target.endswith("/end"):
            target = f"{target}/end"
        try:
            status, _body = await asyncio.to_thread(
                post_bytes,
                target,
                json.dumps(payload).encode("utf-8"),
                {
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {token}",
                    "X-Chef-Session": self.session,
                },
                10,
            )
            self.end_status = status
            self.end_posted = True
            log(f"end {status}")
        except Exception as err:  # noqa: BLE001
            self.notes.append(scrub(f"end failed {err}")[:200])

    def write(self) -> None:
        payload = {
            "readyAt": self.ready_at,
            "durationMs": int(self.now() * 1000),
            "endReason": self.end_reason,
            "endPosted": self.end_posted,
            "endStatus": self.end_status,
            "httpStatus": self.http_status,
            "chime": self.chime,
            "events": self.bus.events,
            "audio": self.audio,
            "flushes": self.flushes,
            "userSpeech": self.user_speech,
            "marks": self.bus.marks,
            "scriptTimeouts": self.script_timeouts,
            "unexpectedClose": self.unexpected_close,
            "maxRms": round(self.max_rms, 5),
            "notes": [scrub(note)[:200] for note in self.notes[-40:]],
        }
        if self.error:
            payload["error"] = self.error
        text = scrub(json.dumps(payload))
        temporary = f"{self.out_path}.tmp"
        with open(temporary, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(temporary, self.out_path)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Scripted Chef WebRTC client")
    parser.add_argument("--url", required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--script", required=True)
    parser.add_argument("--out", required=True)
    return parser.parse_args()


async def amain() -> int:
    args = parse_args()
    token = os.environ.get("CHEF_DEVICE_TOKEN", "")
    if not token:
        print("CHEF_DEVICE_TOKEN is not set", file=sys.stderr)
        return 2
    host = urllib.parse.urlparse(args.url).hostname
    if host not in {"127.0.0.1", "localhost"}:
        print("softdevice only connects to 127.0.0.1", file=sys.stderr)
        return 2
    with open(args.script, encoding="utf-8") as handle:
        script = json.load(handle)
    if not isinstance(script, dict):
        print("script must be a JSON object", file=sys.stderr)
        return 2
    device = SoftDevice(args.url, args.session, script, args.out)
    try:
        await asyncio.wait_for(device.run(), HARD_CAP_S)
    except TimeoutError:
        device.timed_out = True
    finally:
        await device.finish()
    return 0


def main() -> None:
    try:
        code = asyncio.run(amain())
    except KeyboardInterrupt:
        code = 0
    raise SystemExit(code)


if __name__ == "__main__":
    main()
