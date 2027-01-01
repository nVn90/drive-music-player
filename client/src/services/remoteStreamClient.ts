/**
 * Client-side WebRTC signaling + DataChannel consumer for remote playback
 * from an online Ownify Desktop Agent.
 *
 * Strictly uses short-lived playback tokens issued by
 * `POST /api/playback/:trackId/resolve`. Audio bytes flow directly from the
 * user's desktop agent (or temporarily through a TURN relay) — never stored
 * on Ownify servers.
 */

export interface RemotePlaybackOffer {
  sessionId: string;
  playbackToken: string;
  signalingUrl: string;
  iceServers: RTCIceServer[];
  expiresAt: number;
}

export type RemoteStreamState =
  | 'connecting'
  | 'negotiating'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'error';

export class RemoteStreamClient {
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private onState?: (state: RemoteStreamState, detail?: string) => void;
  private onChunk?: (chunk: ArrayBuffer) => void;
  private closed = false;

  constructor(options?: {
    onState?: (state: RemoteStreamState, detail?: string) => void;
    onChunk?: (chunk: ArrayBuffer) => void;
  }) {
    this.onState = options?.onState;
    this.onChunk = options?.onChunk;
  }

  private setState(state: RemoteStreamState, detail?: string): void {
    this.onState?.(state, detail);
  }

  connect(offer: RemotePlaybackOffer): void {
    this.close();
    this.closed = false;
    this.setState('connecting');

    const wsUrl = new URL(offer.signalingUrl, window.location.origin);
    wsUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.searchParams.set('playbackToken', offer.playbackToken);

    const pc = new RTCPeerConnection({ iceServers: offer.iceServers });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (event.candidate && this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(
          JSON.stringify({
            type: 'ice_candidate',
            sessionId: offer.sessionId,
            payload: event.candidate.toJSON(),
          })
        );
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      if (pc.connectionState === 'connected') this.setState('connected');
      else if (pc.connectionState === 'disconnected') this.setState('reconnecting');
      else if (pc.connectionState === 'failed') this.setState('error', 'WebRTC connection failed');
      else if (pc.connectionState === 'closed') this.setState('closed');
    };

    pc.ondatachannel = (event) => {
      const channel = event.channel;
      channel.binaryType = 'arraybuffer';
      this.dc = channel;
      channel.onmessage = (msgEvent) => {
        if (msgEvent.data instanceof ArrayBuffer) {
          this.onChunk?.(msgEvent.data);
        }
      };
    };

    const ws = new WebSocket(wsUrl.toString());
    this.ws = ws;

    ws.onopen = () => {
      this.setState('negotiating');
    };

    ws.onmessage = async (event) => {
      let msg: { type?: string; sessionId?: string; payload?: unknown };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (msg.type === 'sdp_offer' && msg.payload) {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        ws.send(
          JSON.stringify({
            type: 'sdp_answer',
            sessionId: offer.sessionId,
            payload: answer,
          })
        );
      } else if (msg.type === 'ice_candidate' && msg.payload) {
        await pc.addIceCandidate(new RTCIceCandidate(msg.payload as RTCIceCandidateInit));
      }
    };

    ws.onerror = () => {
      if (!this.closed) this.setState('error', 'Signaling channel error');
    };

    ws.onclose = () => {
      if (!this.closed && pc.connectionState !== 'connected') {
        this.setState('closed');
      }
    };
  }

  requestRange(start: number, end: number): boolean {
    if (!this.dc || this.dc.readyState !== 'open') return false;
    this.dc.send(JSON.stringify({ type: 'range_request', start, end }));
    return true;
  }

  close(): void {
    this.closed = true;
    try {
      this.dc?.close();
      this.pc?.close();
      this.ws?.close();
    } catch {
      // ignore teardown errors
    }
    this.dc = null;
    this.pc = null;
    this.ws = null;
  }
}
