import { CANONICAL_URL } from '../config/seo';
import { BlockId, Question } from '../types';

export const PEER_PREFIX = 'adminc1-room-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // 5-letter unambiguous alphabet

export function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

export function normalizeRoomCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 5);
}

export function roomCodeToPeerId(code: string): string {
  return `${PEER_PREFIX}${normalizeRoomCode(code)}`;
}

export function buildRoomInviteUrl(code: string): string {
  const clean = normalizeRoomCode(code);
  return `${CANONICAL_URL}#room=${clean}`;
}

export function buildWhatsAppInviteUrl(code: string, hostName: string): string {
  const clean = normalizeRoomCode(code);
  const link = buildRoomInviteUrl(clean);
  const text = `Te reto a un duelo 1v1 en tiempo real de Administrativo del Estado (C1) con penalización INAP -1/3. Entra con el código ${clean} o abre este enlace: ${link}${
    hostName.trim() ? ` (Sala de ${hostName.trim()})` : ''
  }`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

export function parseRoomCodeFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash || '';
  const match = hash.match(/room=([A-Za-z]{5})/i);
  return match ? normalizeRoomCode(match[1]) : null;
}

export function setRoomHash(code: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (code) {
      const clean = normalizeRoomCode(code);
      window.history.replaceState(null, '', `#room=${clean}`);
    } else if (window.location.hash.includes('room=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  } catch {
    // ignore history errors in restricted iframes
  }
}

export type DuelPhase = 'lobby' | 'playing' | 'reveal' | 'finished';

export interface DuelPlayerState {
  name: string;
  connected: boolean;
  hits: number;
  mistakes: number;
  blanks: number;
  netScore: number;
  answeredCurrent: boolean;
  chosenOption: number | null; // -1 = left blank explicitly, 0..3 = A..D, null = not answered yet
  answeredAtMs: number | null;
}

export interface SanitizedDuelQuestion {
  id: string;
  block: BlockId;
  topic: string;
  question: string;
  options: [string, string, string, string];
}

export interface DuelRevealPayload {
  questionIndex: number;
  correctIndex: 0 | 1 | 2 | 3;
  articleRef: string;
  explanation: string;
  hostOption: number | null;
  guestOption: number | null;
}

export interface DuelConfig {
  block: BlockId | 'all';
  questionCount: 10 | 15 | 20;
  secondsPerQuestion: number;
  useInapPenalty: boolean;
}

export interface DuelSyncState {
  roomCode: string;
  phase: DuelPhase;
  config: DuelConfig;
  questionIndex: number;
  totalQuestions: number;
  secondsLeft: number;
  currentQuestion: SanitizedDuelQuestion | null;
  reveal: DuelRevealPayload | null;
  host: DuelPlayerState;
  guest: DuelPlayerState;
}

export type ClientToHostEvent =
  | { type: 'guest:hello'; name: string }
  | { type: 'guest:answer'; questionIndex: number; optionIndex: number } // optionIndex: 0..3 or -1 (blank)
  | { type: 'guest:ping' };

export type HostToClientEvent =
  | { type: 'state:sync'; state: DuelSyncState }
  | { type: 'host:pong' };

export function sanitizeQuestionForClient(q: Question): SanitizedDuelQuestion {
  return {
    id: q.id,
    block: q.block,
    topic: q.topic,
    question: q.question,
    options: q.options,
  };
}

export function computeDuelScore(
  hits: number,
  mistakes: number,
  useInapPenalty: boolean
): number {
  if (!useInapPenalty) return hits;
  return Math.round((hits - mistakes / 3) * 100) / 100;
}
