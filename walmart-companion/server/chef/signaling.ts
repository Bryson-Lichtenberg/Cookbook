export type CreatedCall = {
  callId: string;
  sdpAnswer: string;
};

export type CreateCallOptions = {
  apiKey: string;
  sdpOffer: string;
  session: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  callsUrl?: string;
};

const CALL_ID_RE = /^rtc_[A-Za-z0-9_]{8,}$/;

export async function createRealtimeCall(options: CreateCallOptions): Promise<CreatedCall> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const form = new FormData();
  form.append('sdp', new Blob([options.sdpOffer], { type: 'application/sdp' }), 'offer.sdp');
  form.append('session', new Blob([JSON.stringify(options.session)], { type: 'application/json' }), 'session.json');
  const response = await fetchImpl(options.callsUrl ?? 'https://api.openai.com/v1/realtime/calls', {
    method: 'POST',
    headers: { Authorization: `Bearer ${options.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  const answer = await response.text();
  if (response.status !== 201 || !answer.startsWith('v=0')) {
    throw new Error(`realtime call failed (${response.status})`);
  }
  const callId = callIdFromLocation(response.headers.get('location'));
  if (!callId) throw new Error('realtime call failed (missing call id)');
  return { callId, sdpAnswer: answer };
}

export async function hangupRealtimeCall(apiKey: string, callId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!CALL_ID_RE.test(callId)) return;
  try {
    await fetchImpl(`https://api.openai.com/v1/realtime/calls/${callId}/hangup`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // The board already received a failure. A leftover call expires on its own.
  }
}

export function callIdFromLocation(location: string | null): string | null {
  if (!location) return null;
  let path = location.trim();
  if (path.startsWith('http://') || path.startsWith('https://')) {
    try {
      path = new URL(path).pathname;
    } catch {
      return null;
    }
  }
  const id = path.split('/').filter(Boolean).pop() ?? '';
  return CALL_ID_RE.test(id) ? id : null;
}

export function sidebandUrl(callId: string): string {
  return `wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`;
}
