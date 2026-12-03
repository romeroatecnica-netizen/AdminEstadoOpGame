import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Peer, { DataConnection } from 'peerjs';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Link2,
  LogOut,
  MessageCircle,
  Play,
  RefreshCw,
  Shield,
  Trophy,
  Users,
  Wifi,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { BLOCK_METADATA } from '../data/syllabus';
import {
  buildRoomInviteUrl,
  buildWhatsAppInviteUrl,
  ClientToHostEvent,
  computeDuelScore,
  DuelConfig,
  DuelPlayerState,
  DuelSyncState,
  generateRoomCode,
  HostToClientEvent,
  normalizeRoomCode,
  roomCodeToPeerId,
  sanitizeQuestionForClient,
  setRoomHash,
} from '../engine/peerDuel';
import { deterministicShuffle, getQuestionsByBlock } from '../engine/questionBank';
import { BlockId, Question } from '../types';

interface DueloMultiplayerViewProps {
  allQuestions: Question[];
  initialRoomCode?: string | null;
  onAttemptQuestion: (question: Question, selectedIndex: number, xpPerHit?: number) => void;
  onDuelFinishedXp: (xpBonus: number) => void;
  onDuelActiveChange: (active: boolean) => void;
}

type Role = 'none' | 'host' | 'guest';

function emptyPlayer(name: string, connected: boolean): DuelPlayerState {
  return {
    name,
    connected,
    hits: 0,
    mistakes: 0,
    blanks: 0,
    netScore: 0,
    answeredCurrent: false,
    chosenOption: null,
    answeredAtMs: null,
  };
}

export const DueloMultiplayerView: React.FC<DueloMultiplayerViewProps> = ({
  allQuestions,
  initialRoomCode,
  onAttemptQuestion,
  onDuelFinishedXp,
  onDuelActiveChange,
}) => {
  const [role, setRole] = useState<Role>('none');
  const [playerName, setPlayerName] = useState<string>('');
  const [joinCodeInput, setJoinCodeInput] = useState<string>(
    initialRoomCode ? normalizeRoomCode(initialRoomCode) : ''
  );
  const [connectionStatus, setConnectionStatus] = useState<
    'idle' | 'connecting' | 'waiting' | 'connected' | 'error'
  >('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedType, setCopiedType] = useState<'code' | 'link' | null>(null);

  // Authoritative state (used directly by Host, or synced from Host on Guest)
  const [syncState, setSyncState] = useState<DuelSyncState | null>(null);
  const [guestOptimisticOption, setGuestOptimisticOption] = useState<number | null>(null);

  // Refs for PeerJS & Host match internals
  const peerRef = useRef<Peer | null>(null);
  const connRef = useRef<DataConnection | null>(null);
  const hostStateRef = useRef<DuelSyncState | null>(null);
  const hostQuestionsRef = useRef<Question[]>([]);
  const roundStartMsRef = useRef<number>(0);
  const recordedRevealRef = useRef<number>(-1);
  const recordedFinishRef = useRef<boolean>(false);
  const allQuestionsMap = useMemo(() => {
    const m = new Map<string, Question>();
    allQuestions.forEach((q) => m.set(q.id, q));
    return m;
  }, [allQuestions]);

  // Keep initialRoomCode synced if URL hash changes while in lobby
  useEffect(() => {
    if (initialRoomCode && role === 'none') {
      setJoinCodeInput(normalizeRoomCode(initialRoomCode));
    }
  }, [initialRoomCode, role]);

  // Notify App when an active duel is underway so footer/ads hide during live play
  useEffect(() => {
    const isLive =
      syncState !== null &&
      (syncState.phase === 'playing' || syncState.phase === 'reveal');
    onDuelActiveChange(isLive);
  }, [syncState, onDuelActiveChange]);

  const cleanupPeer = useCallback(() => {
    try {
      connRef.current?.close();
    } catch {
      // ignore
    }
    try {
      peerRef.current?.destroy();
    } catch {
      // ignore
    }
    connRef.current = null;
    peerRef.current = null;
    hostStateRef.current = null;
    hostQuestionsRef.current = [];
    recordedRevealRef.current = -1;
    recordedFinishRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      cleanupPeer();
      onDuelActiveChange(false);
    };
  }, [cleanupPeer, onDuelActiveChange]);

  const broadcastStateToGuest = useCallback((state: DuelSyncState) => {
    const conn = connRef.current;
    if (!conn || !conn.open) return;

    // During 'playing', hide Host's chosenOption so Guest cannot inspect it early
    const sanitizedForGuest: DuelSyncState =
      state.phase === 'playing'
        ? {
            ...state,
            host: { ...state.host, chosenOption: null },
          }
        : state;

    const msg: HostToClientEvent = { type: 'state:sync', state: sanitizedForGuest };
    try {
      conn.send(msg);
    } catch {
      // ignore transient send errors
    }
  }, []);

  const commitHostState = useCallback(
    (next: DuelSyncState) => {
      hostStateRef.current = next;
      setSyncState(next);
      broadcastStateToGuest(next);
    },
    [broadcastStateToGuest]
  );

  const resolveCurrentRoundAsHost = useCallback(
    (current: DuelSyncState): DuelSyncState => {
      const q = hostQuestionsRef.current[current.questionIndex];
      if (!q) return current;

      const penalty = current.config.useInapPenalty;
      const evalPlayer = (p: DuelPlayerState): DuelPlayerState => {
        const opt = p.chosenOption;
        const isBlank = opt === null || opt === -1;
        const isHit = !isBlank && opt === q.correctIndex;
        const isMistake = !isBlank && opt !== q.correctIndex;
        const hits = p.hits + (isHit ? 1 : 0);
        const mistakes = p.mistakes + (isMistake ? 1 : 0);
        const blanks = p.blanks + (isBlank ? 1 : 0);
        return {
          ...p,
          hits,
          mistakes,
          blanks,
          netScore: computeDuelScore(hits, mistakes, penalty),
        };
      };

      return {
        ...current,
        phase: 'reveal',
        secondsLeft: 0,
        host: evalPlayer(current.host),
        guest: evalPlayer(current.guest),
        reveal: {
          questionIndex: current.questionIndex,
          correctIndex: q.correctIndex,
          articleRef: q.articleRef,
          explanation: q.explanation,
          hostOption: current.host.chosenOption,
          guestOption: current.guest.chosenOption,
        },
      };
    },
    []
  );

  // Host 1-second authoritative round countdown
  useEffect(() => {
    if (role !== 'host' || !syncState || syncState.phase !== 'playing') return;

    const timer = window.setInterval(() => {
      const curr = hostStateRef.current;
      if (!curr || curr.phase !== 'playing') return;
      if (curr.secondsLeft <= 1) {
        commitHostState(resolveCurrentRoundAsHost(curr));
      } else {
        commitHostState({
          ...curr,
          secondsLeft: curr.secondsLeft - 1,
        });
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [role, syncState?.phase, commitHostState, resolveCurrentRoundAsHost]);

  // Record XP & Clínica de Fallos locally for each player when a round reveals or match finishes
  useEffect(() => {
    if (!syncState) return;
    if (syncState.phase === 'reveal' && syncState.reveal) {
      const idx = syncState.reveal.questionIndex;
      if (recordedRevealRef.current !== idx && syncState.currentQuestion) {
        recordedRevealRef.current = idx;
        const myOpt =
          role === 'host'
            ? syncState.reveal.hostOption
            : syncState.reveal.guestOption;
        const fullQ = allQuestionsMap.get(syncState.currentQuestion.id);
        if (fullQ && myOpt !== null && myOpt >= 0) {
          onAttemptQuestion(fullQ, myOpt, 15);
        }
      }
    }

    if (syncState.phase === 'finished' && !recordedFinishRef.current) {
      recordedFinishRef.current = true;
      const myScore =
        role === 'host' ? syncState.host.netScore : syncState.guest.netScore;
      const rivalScore =
        role === 'host' ? syncState.guest.netScore : syncState.host.netScore;
      const xp = myScore > rivalScore ? 60 : myScore === rivalScore ? 35 : 25;
      onDuelFinishedXp(xp);
    }
  }, [
    syncState,
    role,
    allQuestionsMap,
    onAttemptQuestion,
    onDuelFinishedXp,
  ]);

  // Reset Guest optimistic lock whenever questionIndex changes
  useEffect(() => {
    setGuestOptimisticOption(null);
  }, [syncState?.questionIndex, syncState?.phase]);

  // HOST: Create room with 5-letter code
  const handleCreateRoom = useCallback(
    (attempt = 0) => {
      if (attempt > 3) {
        setConnectionStatus('error');
        setErrorMessage('No se pudo asignar un código libre en el servidor WebRTC. Inténtalo de nuevo.');
        return;
      }

      cleanupPeer();
      const code = generateRoomCode();
      const hostDisplayName = playerName.trim() || 'Jugador 1 (Anfitrión)';

      setRole('host');
      setConnectionStatus('connecting');
      setErrorMessage(null);

      const peer = new Peer(roomCodeToPeerId(code), {
        debug: 0,
      });
      peerRef.current = peer;

      const initialState: DuelSyncState = {
        roomCode: code,
        phase: 'lobby',
        config: {
          block: 'all',
          questionCount: 10,
          secondsPerQuestion: 25,
          useInapPenalty: true,
        },
        questionIndex: 0,
        totalQuestions: 10,
        secondsLeft: 25,
        currentQuestion: null,
        reveal: null,
        host: emptyPlayer(hostDisplayName, true),
        guest: emptyPlayer('Esperando al Jugador 2...', false),
      };

      peer.on('open', () => {
        setConnectionStatus('waiting');
        setRoomHash(code);
        commitHostState(initialState);
      });

      peer.on('connection', (conn) => {
        // Keep the latest active guest connection
        if (connRef.current && connRef.current !== conn) {
          try {
            connRef.current.close();
          } catch {
            // ignore
          }
        }
        connRef.current = conn;

        conn.on('open', () => {
          setConnectionStatus('connected');
          const curr = hostStateRef.current;
          if (curr) {
            commitHostState({
              ...curr,
              guest: {
                ...curr.guest,
                name:
                  curr.guest.name === 'Esperando al Jugador 2...'
                    ? 'Jugador 2'
                    : curr.guest.name,
                connected: true,
              },
            });
          }
        });

        conn.on('data', (rawData) => {
          const msg = rawData as ClientToHostEvent;
          const curr = hostStateRef.current;
          if (!msg || !curr) return;

          if (msg.type === 'guest:hello') {
            setConnectionStatus('connected');
            commitHostState({
              ...curr,
              guest: {
                ...curr.guest,
                name: msg.name.trim() || 'Jugador 2',
                connected: true,
              },
            });
          } else if (msg.type === 'guest:answer') {
            if (
              curr.phase !== 'playing' ||
              msg.questionIndex !== curr.questionIndex ||
              curr.guest.answeredCurrent
            ) {
              return;
            }
            const nextState: DuelSyncState = {
              ...curr,
              guest: {
                ...curr.guest,
                answeredCurrent: true,
                chosenOption: msg.optionIndex,
                answeredAtMs: Date.now() - roundStartMsRef.current,
              },
            };

            if (nextState.host.answeredCurrent && nextState.guest.answeredCurrent) {
              commitHostState(resolveCurrentRoundAsHost(nextState));
            } else {
              commitHostState(nextState);
            }
          } else if (msg.type === 'guest:ping') {
            try {
              const pong: HostToClientEvent = { type: 'host:pong' };
              conn.send(pong);
            } catch {
              // ignore
            }
          }
        });

        conn.on('close', () => {
          const curr = hostStateRef.current;
          if (curr) {
            setConnectionStatus('waiting');
            commitHostState({
              ...curr,
              guest: {
                ...curr.guest,
                connected: false,
              },
            });
          }
        });

        conn.on('error', () => {
          setErrorMessage('Se perdió momentáneamente el canal P2P con el Jugador 2.');
        });
      });

      peer.on('error', (err) => {
        if (err.type === 'unavailable-id') {
          handleCreateRoom(attempt + 1);
          return;
        }
        setConnectionStatus('error');
        setErrorMessage(
          'No se pudo conectar al servidor de señalización WebRTC. Verifica tu conexión a internet.'
        );
      });
    },
    [
      cleanupPeer,
      playerName,
      commitHostState,
      resolveCurrentRoundAsHost,
    ]
  );

  // GUEST: Join room via 5-letter code
  const handleJoinRoom = useCallback(
    (codeOverride?: string) => {
      const code = normalizeRoomCode(codeOverride ?? joinCodeInput);
      if (code.length !== 5) {
        setErrorMessage('Introduce un código válido de 5 letras (por ejemplo, ABCDE).');
        return;
      }

      cleanupPeer();
      const guestName = playerName.trim() || 'Jugador 2';

      setRole('guest');
      setConnectionStatus('connecting');
      setErrorMessage(null);
      setRoomHash(code);

      const peer = new Peer({ debug: 0 });
      peerRef.current = peer;

      const connectTimeout = window.setTimeout(() => {
        if (!connRef.current?.open) {
          setConnectionStatus('error');
          setErrorMessage(
            `No se encontró la sala "${code}". Asegúrate de que el Jugador 1 tenga la sala abierta.`
          );
        }
      }, 12000);

      peer.on('open', () => {
        const conn = peer.connect(roomCodeToPeerId(code), { reliable: true });
        connRef.current = conn;

        conn.on('open', () => {
          window.clearTimeout(connectTimeout);
          setConnectionStatus('connected');
          const hello: ClientToHostEvent = {
            type: 'guest:hello',
            name: guestName,
          };
          conn.send(hello);
        });

        conn.on('data', (rawData) => {
          const msg = rawData as HostToClientEvent;
          if (msg?.type === 'state:sync') {
            setSyncState(msg.state);
          }
        });

        conn.on('close', () => {
          window.clearTimeout(connectTimeout);
          setConnectionStatus('error');
          setErrorMessage('El anfitrión cerró la sala o se desconectó.');
        });

        conn.on('error', () => {
          window.clearTimeout(connectTimeout);
          setConnectionStatus('error');
          setErrorMessage('No se pudo establecer el canal directo WebRTC con el anfitrión.');
        });
      });

      peer.on('error', (err) => {
        window.clearTimeout(connectTimeout);
        setConnectionStatus('error');
        if (err.type === 'peer-unavailable') {
          setErrorMessage(
            `La sala "${code}" no existe o el Jugador 1 ya salió de ella.`
          );
        } else {
          setErrorMessage('Error de red WebRTC al conectar con la sala.');
        }
      });
    },
    [joinCodeInput, cleanupPeer, playerName]
  );

  // Auto-join if user clicked a #room=ABCDE link? Pre-fill and let them confirm with 1 click or name!
  // Let's keep a clear 1-click button with pre-filled code so Player 2 can set their name if desired.

  const handleLeaveRoom = () => {
    cleanupPeer();
    setRole('none');
    setSyncState(null);
    setConnectionStatus('idle');
    setErrorMessage(null);
    setRoomHash(null);
  };

  const handleHostConfigChange = (patch: Partial<DuelConfig>) => {
    const curr = hostStateRef.current;
    if (role !== 'host' || !curr || curr.phase !== 'lobby') return;
    const nextConfig = { ...curr.config, ...patch };
    commitHostState({
      ...curr,
      config: nextConfig,
      totalQuestions: nextConfig.questionCount,
      secondsLeft: nextConfig.secondsPerQuestion,
    });
  };

  const handleStartDuel = () => {
    const curr = hostStateRef.current;
    if (role !== 'host' || !curr) return;

    const pool = getQuestionsByBlock(allQuestions, curr.config.block);
    const seed = Date.now() % 1000000;
    const picked = deterministicShuffle(pool, seed).slice(0, curr.config.questionCount);
    if (picked.length === 0) return;

    hostQuestionsRef.current = picked;
    recordedRevealRef.current = -1;
    recordedFinishRef.current = false;
    roundStartMsRef.current = Date.now();

    commitHostState({
      ...curr,
      phase: 'playing',
      questionIndex: 0,
      totalQuestions: picked.length,
      secondsLeft: curr.config.secondsPerQuestion,
      currentQuestion: sanitizeQuestionForClient(picked[0]),
      reveal: null,
      host: emptyPlayer(curr.host.name, true),
      guest: emptyPlayer(curr.guest.name, curr.guest.connected),
    });
  };

  const handleSubmitAnswer = (optionIndex: number) => {
    if (!syncState || syncState.phase !== 'playing') return;

    if (role === 'host') {
      const curr = hostStateRef.current;
      if (!curr || curr.phase !== 'playing' || curr.host.answeredCurrent) return;

      const nextState: DuelSyncState = {
        ...curr,
        host: {
          ...curr.host,
          answeredCurrent: true,
          chosenOption: optionIndex,
          answeredAtMs: Date.now() - roundStartMsRef.current,
        },
      };

      if (nextState.host.answeredCurrent && nextState.guest.answeredCurrent) {
        commitHostState(resolveCurrentRoundAsHost(nextState));
      } else {
        commitHostState(nextState);
      }
    } else if (role === 'guest') {
      if (guestOptimisticOption !== null || syncState.guest.answeredCurrent) return;
      setGuestOptimisticOption(optionIndex);
      const msg: ClientToHostEvent = {
        type: 'guest:answer',
        questionIndex: syncState.questionIndex,
        optionIndex,
      };
      connRef.current?.send(msg);
    }
  };

  const handleHostNextRound = () => {
    const curr = hostStateRef.current;
    if (role !== 'host' || !curr || curr.phase !== 'reveal') return;

    const nextIdx = curr.questionIndex + 1;
    if (nextIdx >= hostQuestionsRef.current.length) {
      commitHostState({
        ...curr,
        phase: 'finished',
      });
      return;
    }

    roundStartMsRef.current = Date.now();
    commitHostState({
      ...curr,
      phase: 'playing',
      questionIndex: nextIdx,
      secondsLeft: curr.config.secondsPerQuestion,
      currentQuestion: sanitizeQuestionForClient(hostQuestionsRef.current[nextIdx]),
      reveal: null,
      host: {
        ...curr.host,
        answeredCurrent: false,
        chosenOption: null,
        answeredAtMs: null,
      },
      guest: {
        ...curr.guest,
        answeredCurrent: false,
        chosenOption: null,
        answeredAtMs: null,
      },
    });
  };

  const handleHostRematch = () => {
    const curr = hostStateRef.current;
    if (role !== 'host' || !curr) return;
    recordedRevealRef.current = -1;
    recordedFinishRef.current = false;

    commitHostState({
      ...curr,
      phase: 'lobby',
      questionIndex: 0,
      secondsLeft: curr.config.secondsPerQuestion,
      currentQuestion: null,
      reveal: null,
      host: emptyPlayer(curr.host.name, true),
      guest: emptyPlayer(curr.guest.name, curr.guest.connected),
    });
  };

  const handleCopy = async (text: string, type: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedType(type);
      setTimeout(() => setCopiedType(null), 2000);
    } catch {
      setCopiedType(null);
    }
  };

  const letters = ['A', 'B', 'C', 'D'];

  // 1) ENTRY SCREEN (Create Room or Join with 5-letter code)
  if (role === 'none' || !syncState) {
    return (
      <section className="space-y-6">
        <div>
          <p className="text-xs font-medium text-[#1E3A8A]">
            WebRTC P2P con PeerJS · Coste cero y sin base de datos
          </p>
          <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Duelo Multijugador 1v1 en Tiempo Real
          </h1>
          <p className="mt-1.5 max-w-3xl text-sm text-slate-600">
            Crea una sala privada con un código de 5 letras, envía el enlace por WhatsApp a otro
            opositor y competid en tiempo real sobre los 6 bloques del temario C1 con penalización
            INAP (−1/3).
          </p>
        </div>

        {/* Player Nickname */}
        <div className="rounded-xl border border-[#E2E8F0] bg-white p-5">
          <label
            htmlFor="duel-player-name"
            className="block text-xs font-semibold text-slate-700"
          >
            Tu nombre o alias en la sala (opcional)
          </label>
          <input
            id="duel-player-name"
            type="text"
            maxLength={24}
            value={playerName}
            onChange={(e) => setPlayerName(e.target.value)}
            placeholder="Ej. Laura C1 / Carlos Madrid"
            className="mt-2 w-full max-w-sm rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-2 text-sm text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
          />
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-[#DC2626]/30 bg-red-50 p-4 text-sm text-[#DC2626]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        )}

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {/* Card 1: Host creates room */}
          <div className="flex flex-col justify-between rounded-xl border border-[#E2E8F0] bg-white p-6">
            <div>
              <div className="flex items-center gap-2 text-xs font-semibold text-[#1E3A8A]">
                <Users className="h-4 w-4" aria-hidden="true" />
                <span>Jugador 1 · Anfitrión</span>
              </div>
              <h2 className="mt-2 font-display text-xl font-bold text-slate-900">
                Crear sala privada
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Genera al instante un código de 5 letras y un enlace directo{' '}
                <code className="font-mono text-xs text-slate-800">#room=ABCDE</code> para
                mandarlo por WhatsApp. Tú eliges el bloque y el número de preguntas.
              </p>
            </div>

            <div className="mt-6">
              <button
                type="button"
                disabled={connectionStatus === 'connecting'}
                onClick={() => handleCreateRoom(0)}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#1E3A8A] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#172E6E] disabled:opacity-60"
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                <span>
                  {connectionStatus === 'connecting' && role === 'host'
                    ? 'Abriendo sala WebRTC...'
                    : 'Crear sala'}
                </span>
              </button>
            </div>
          </div>

          {/* Card 2: Guest joins with 5-letter code */}
          <div className="flex flex-col justify-between rounded-xl border border-[#E2E8F0] bg-white p-6">
            <div>
              <div className="flex items-center gap-2 text-xs font-semibold text-[#059669]">
                <Link2 className="h-4 w-4" aria-hidden="true" />
                <span>Jugador 2 · Invitado</span>
              </div>
              <h2 className="mt-2 font-display text-xl font-bold text-slate-900">
                Unirse con código de 5 letras
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                Si un compañero te ha pasado un código de sala (o has abierto su enlace de WhatsApp),
                introdúcelo aquí para conectarte directamente punto a punto.
              </p>

              <div className="mt-4">
                <label
                  htmlFor="join-room-code"
                  className="block text-xs font-semibold text-slate-700"
                >
                  Código de sala (5 letras)
                </label>
                <input
                  id="join-room-code"
                  type="text"
                  maxLength={5}
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(normalizeRoomCode(e.target.value))}
                  placeholder="ABCDE"
                  className="mt-1.5 w-full rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-4 py-2.5 text-center font-mono-tabular text-xl font-bold uppercase tracking-[0.3em] text-[#1E3A8A] focus:border-[#1E3A8A] focus:outline-none"
                />
              </div>
            </div>

            <div className="mt-5 flex gap-2">
              <button
                type="button"
                disabled={joinCodeInput.length !== 5 || connectionStatus === 'connecting'}
                onClick={() => handleJoinRoom()}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-[#1E3A8A] bg-white px-5 py-3 text-sm font-semibold text-[#1E3A8A] transition-colors hover:bg-[#1E3A8A] hover:text-white disabled:opacity-40"
              >
                <Wifi className="h-4 w-4" aria-hidden="true" />
                <span>
                  {connectionStatus === 'connecting' && role === 'guest'
                    ? 'Conectando P2P...'
                    : 'Entrar en sala'}
                </span>
              </button>
              {role === 'guest' && connectionStatus === 'error' && (
                <button
                  type="button"
                  onClick={handleLeaveRoom}
                  className="rounded-lg border border-[#E2E8F0] px-4 py-3 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  Cancelar
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
    );
  }

  const inviteUrl = buildRoomInviteUrl(syncState.roomCode);
  const whatsappUrl = buildWhatsAppInviteUrl(syncState.roomCode, syncState.host.name);
  const myPlayer = role === 'host' ? syncState.host : syncState.guest;
  const rivalPlayer = role === 'host' ? syncState.guest : syncState.host;

  // 2) LOBBY SCREEN (Host shares code/WhatsApp & configures match; Guest waits)
  if (syncState.phase === 'lobby') {
    return (
      <section className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E8F0] pb-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-[#1E3A8A]">
              {syncState.guest.connected ? (
                <>
                  <Wifi className="h-4 w-4 text-[#059669]" aria-hidden="true" />
                  <span className="text-[#059669]">Conexión P2P activa · Ambos listos</span>
                </>
              ) : (
                <>
                  <WifiOff className="h-4 w-4 text-[#D97706]" aria-hidden="true" />
                  <span className="text-[#D97706]">Esperando conexión del Jugador 2</span>
                </>
              )}
            </div>
            <h1 className="mt-1 font-display text-2xl font-bold text-slate-900">
              Sala de Duelo · Código{' '}
              <span className="font-mono-tabular text-[#1E3A8A]">{syncState.roomCode}</span>
            </h1>
          </div>

          <button
            type="button"
            onClick={handleLeaveRoom}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2E8F0] bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Salir de la sala</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
          {/* Left: Invite & Players */}
          <div className="lg:col-span-7 space-y-5">
            {role === 'host' && (
              <div className="rounded-xl border border-[#E2E8F0] bg-white p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <div className="text-xs font-semibold text-slate-500">
                      Código de sala (5 letras)
                    </div>
                    <div className="mt-1 font-mono-tabular text-3xl font-extrabold tracking-[0.25em] text-[#1E3A8A]">
                      {syncState.roomCode}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopy(syncState.roomCode, 'code')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      {copiedType === 'code' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-[#059669]" />
                          <span>Código copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copiar código</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleCopy(inviteUrl, 'link')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      {copiedType === 'link' ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-[#059669]" />
                          <span>Enlace copiado</span>
                        </>
                      ) : (
                        <>
                          <Link2 className="h-3.5 w-3.5" />
                          <span>Copiar enlace</span>
                        </>
                      )}
                    </button>

                    <a
                      href={whatsappUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#059669] px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                    >
                      <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Mandar por WhatsApp</span>
                    </a>
                  </div>
                </div>

                <div className="rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 font-mono text-xs text-slate-600 break-all">
                  {inviteUrl}
                </div>
              </div>
            )}

            {/* Players Presence */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="rounded-xl border border-[#E2E8F0] bg-white p-5">
                <div className="text-xs font-medium text-slate-500">Jugador 1 (Anfitrión)</div>
                <div className="mt-1 font-display text-base font-bold text-slate-900">
                  {syncState.host.name}
                </div>
                <div className="mt-2 text-xs font-semibold text-[#059669]">
                  Conectado en sala
                </div>
              </div>

              <div className="rounded-xl border border-[#E2E8F0] bg-white p-5">
                <div className="text-xs font-medium text-slate-500">Jugador 2 (Invitado)</div>
                <div className="mt-1 font-display text-base font-bold text-slate-900">
                  {syncState.guest.name}
                </div>
                <div
                  className={`mt-2 text-xs font-semibold ${
                    syncState.guest.connected ? 'text-[#059669]' : 'text-[#D97706]'
                  }`}
                >
                  {syncState.guest.connected
                    ? 'Conectado en tiempo real'
                    : 'Pendiente de entrar por enlace o código'}
                </div>
              </div>
            </div>
          </div>

          {/* Right: Match Settings */}
          <div className="lg:col-span-5 rounded-xl border border-[#E2E8F0] bg-white p-6 space-y-5">
            <h2 className="font-display text-base font-bold text-slate-900">
              Reglas del duelo 1v1
            </h2>

            {role === 'host' ? (
              <>
                <div>
                  <label
                    htmlFor="duel-block-select"
                    className="block text-xs font-semibold text-slate-700"
                  >
                    Bloque temático
                  </label>
                  <select
                    id="duel-block-select"
                    value={syncState.config.block}
                    onChange={(e) => {
                      const val = e.target.value;
                      handleHostConfigChange({
                        block: val === 'all' ? 'all' : (Number(val) as BlockId),
                      });
                    }}
                    className="mt-1.5 w-full rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="all">Todos los bloques (I al VI mixto)</option>
                    {([1, 2, 3, 4, 5, 6] as BlockId[]).map((b) => (
                      <option key={b} value={b}>
                        {BLOCK_METADATA[b].roman}: {BLOCK_METADATA[b].shortTitle}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-xs font-semibold text-slate-700">Nº Preguntas</div>
                    <div className="mt-1.5 flex gap-1.5">
                      {([10, 15, 20] as const).map((cnt) => (
                        <button
                          key={cnt}
                          type="button"
                          onClick={() => handleHostConfigChange({ questionCount: cnt })}
                          className={`flex-1 rounded-md border py-1.5 text-xs font-semibold tabular-nums ${
                            syncState.config.questionCount === cnt
                              ? 'border-[#1E3A8A] bg-[#1E3A8A] text-white'
                              : 'border-[#E2E8F0] bg-[#F8FAFC] text-slate-700'
                          }`}
                        >
                          {cnt}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="text-xs font-semibold text-slate-700">Segundos / preg.</div>
                    <div className="mt-1.5 flex gap-1.5">
                      {([20, 25, 35] as const).map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          onClick={() => handleHostConfigChange({ secondsPerQuestion: sec })}
                          className={`flex-1 rounded-md border py-1.5 text-xs font-semibold tabular-nums ${
                            syncState.config.secondsPerQuestion === sec
                              ? 'border-[#1E3A8A] bg-[#1E3A8A] text-white'
                              : 'border-[#E2E8F0] bg-[#F8FAFC] text-slate-700'
                          }`}
                        >
                          {sec}s
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <label className="flex items-center gap-2.5 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={syncState.config.useInapPenalty}
                    onChange={(e) =>
                      handleHostConfigChange({ useInapPenalty: e.target.checked })
                    }
                    className="h-4 w-4 rounded border-slate-300 text-[#1E3A8A]"
                  />
                  <span>Aplicar penalización oficial INAP (-1/3 por fallo)</span>
                </label>

                <button
                  type="button"
                  disabled={!syncState.guest.connected}
                  onClick={handleStartDuel}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#1E3A8A] px-5 py-3 text-sm font-semibold text-white hover:bg-[#172E6E] disabled:opacity-40"
                >
                  <Play className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {syncState.guest.connected
                      ? 'Comenzar duelo ahora'
                      : 'Esperando al Jugador 2 para empezar'}
                  </span>
                </button>
              </>
            ) : (
              <div className="space-y-3 text-xs text-slate-600">
                <div className="flex justify-between rounded-lg bg-[#F8FAFC] px-3 py-2">
                  <span>Bloque seleccionado</span>
                  <strong className="text-slate-900">
                    {syncState.config.block === 'all'
                      ? 'Todos (I–VI)'
                      : BLOCK_METADATA[syncState.config.block].roman}
                  </strong>
                </div>
                <div className="flex justify-between rounded-lg bg-[#F8FAFC] px-3 py-2 tabular-nums">
                  <span>Preguntas</span>
                  <strong className="text-slate-900">{syncState.config.questionCount}</strong>
                </div>
                <div className="flex justify-between rounded-lg bg-[#F8FAFC] px-3 py-2 tabular-nums">
                  <span>Tiempo por pregunta</span>
                  <strong className="text-slate-900">
                    {syncState.config.secondsPerQuestion} s
                  </strong>
                </div>
                <div className="flex justify-between rounded-lg bg-[#F8FAFC] px-3 py-2">
                  <span>Penalización</span>
                  <strong className="text-slate-900">
                    {syncState.config.useInapPenalty ? 'Oficial INAP (-1/3)' : 'Sin penalización'}
                  </strong>
                </div>
                <p className="pt-2 text-center font-medium text-[#1E3A8A]">
                  Conectado con {syncState.host.name}. Esperando a que inicie la partida...
                </p>
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  // 3) FINISHED PODIUM
  if (syncState.phase === 'finished') {
    const iWon = myPlayer.netScore > rivalPlayer.netScore;
    const isDraw = myPlayer.netScore === rivalPlayer.netScore;

    return (
      <section className="mx-auto max-w-3xl rounded-xl border border-[#E2E8F0] bg-white p-8 space-y-6">
        <div className="text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-[#D97706]/10 text-[#D97706]">
            <Trophy className="h-6 w-6" aria-hidden="true" />
          </div>
          <p className="mt-3 text-xs font-semibold text-[#1E3A8A]">
            Sala {syncState.roomCode} · Duelo finalizado ({syncState.totalQuestions} preguntas)
          </p>
          <h1 className="mt-1 font-display text-2xl font-extrabold text-slate-900 sm:text-3xl">
            {iWon
              ? '¡Victoria en el duelo C1!'
              : isDraw
              ? 'Empate técnico en puntuación neta'
              : `Victoria para ${rivalPlayer.name}`}
          </h1>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {[
            { label: `${myPlayer.name} (Tú)`, p: myPlayer, highlight: iWon },
            {
              label: rivalPlayer.name,
              p: rivalPlayer,
              highlight: !iWon && !isDraw,
            },
          ].map((entry, idx) => (
            <div
              key={idx}
              className={`rounded-xl border p-5 ${
                entry.highlight
                  ? 'border-[#1E3A8A] bg-[#1E3A8A]/5'
                  : 'border-[#E2E8F0] bg-[#F8FAFC]'
              }`}
            >
              <div className="text-xs font-semibold text-slate-600">{entry.label}</div>
              <div className="mt-1 font-mono-tabular text-3xl font-extrabold text-[#1E3A8A]">
                {entry.p.netScore.toFixed(2)}{' '}
                <span className="text-xs font-normal text-slate-500">pts netos</span>
              </div>
              <div className="mt-3 flex items-center gap-4 text-xs tabular-nums">
                <span className="text-[#059669] font-semibold">
                  {entry.p.hits} aciertos
                </span>
                <span className="text-[#DC2626] font-semibold">
                  {entry.p.mistakes} fallos
                </span>
                <span className="text-slate-500">{entry.p.blanks} en blanco</span>
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          {role === 'host' ? (
            <button
              type="button"
              onClick={handleHostRematch}
              className="inline-flex items-center gap-2 rounded-lg bg-[#1E3A8A] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#172E6E]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Jugar revancha (misma sala)</span>
            </button>
          ) : (
            <span className="text-xs text-slate-500">
              Esperando por si {syncState.host.name} abre revancha...
            </span>
          )}
          <button
            type="button"
            onClick={handleLeaveRoom}
            className="rounded-lg border border-[#E2E8F0] bg-white px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            Salir de la sala
          </button>
        </div>
      </section>
    );
  }

  // 4) LIVE PLAYING / ROUND REVEAL SCREEN
  const currentQ = syncState.currentQuestion;
  if (!currentQ) return null;

  const isRevealed = syncState.phase === 'reveal' && syncState.reveal !== null;
  const mySelected =
    isRevealed && syncState.reveal
      ? role === 'host'
        ? syncState.reveal.hostOption
        : syncState.reveal.guestOption
      : role === 'host'
      ? syncState.host.chosenOption
      : guestOptimisticOption ?? syncState.guest.chosenOption;

  const myAnswered =
    role === 'host'
      ? syncState.host.answeredCurrent
      : guestOptimisticOption !== null || syncState.guest.answeredCurrent;

  return (
    <section className="mx-auto max-w-4xl space-y-5">
      {/* Live Scoreboard Header */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 items-center rounded-xl border border-[#E2E8F0] bg-white p-4">
        <div className="flex items-center justify-between sm:justify-start sm:gap-3">
          <div>
            <div className="text-[11px] font-medium text-slate-500">{myPlayer.name} (Tú)</div>
            <div className="font-mono-tabular text-xl font-extrabold text-[#1E3A8A]">
              {myPlayer.netScore.toFixed(2)} pts
            </div>
          </div>
          <span
            className={`text-xs font-semibold ${
              myAnswered ? 'text-[#059669]' : 'text-slate-400'
            }`}
          >
            {myAnswered ? 'Respondido' : 'Eligiendo...'}
          </span>
        </div>

        <div className="flex flex-col items-center justify-center border-y sm:border-y-0 sm:border-x border-[#E2E8F0] py-2 sm:py-0">
          <div className="text-[11px] font-semibold text-slate-500 tabular-nums">
            Pregunta {syncState.questionIndex + 1} / {syncState.totalQuestions}
          </div>
          <div
            className={`mt-0.5 inline-flex items-center gap-1.5 font-mono-tabular text-lg font-bold ${
              syncState.secondsLeft <= 5 && !isRevealed
                ? 'text-[#DC2626]'
                : 'text-slate-900'
            }`}
          >
            <Clock className="h-4 w-4" aria-hidden="true" />
            <span>{isRevealed ? 'Resuelta' : `${syncState.secondsLeft}s`}</span>
          </div>
        </div>

        <div className="flex items-center justify-between sm:justify-end sm:gap-3">
          <span
            className={`text-xs font-semibold ${
              rivalPlayer.answeredCurrent ? 'text-[#059669]' : 'text-slate-400'
            }`}
          >
            {rivalPlayer.answeredCurrent ? 'Respondido' : 'Pensando...'}
          </span>
          <div className="text-right">
            <div className="text-[11px] font-medium text-slate-500">{rivalPlayer.name}</div>
            <div className="font-mono-tabular text-xl font-extrabold text-slate-800">
              {rivalPlayer.netScore.toFixed(2)} pts
            </div>
          </div>
        </div>
      </div>

      {/* Question Card */}
      <div className="rounded-xl border border-[#E2E8F0] bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            <strong className="text-[#1E3A8A]">
              {BLOCK_METADATA[currentQ.block].roman}
            </strong>
            <span aria-hidden="true"> · </span>
            <span>{currentQ.topic}</span>
          </span>
          <span className="inline-flex items-center gap-1 font-medium text-slate-500">
            <Shield className="h-3.5 w-3.5 text-[#1E3A8A]" aria-hidden="true" />
            {syncState.config.useInapPenalty ? 'Penalización -1/3 activa' : 'Sin penalización'}
          </span>
        </div>

        <h2 className="mt-3 text-base font-semibold leading-relaxed text-slate-900 sm:text-lg">
          {currentQ.question}
        </h2>

        <div className="mt-5 space-y-2.5">
          {currentQ.options.map((opt, idx) => {
            const pickedByMe = mySelected === idx;
            const rivalPicked =
              isRevealed &&
              syncState.reveal &&
              (role === 'host'
                ? syncState.reveal.guestOption === idx
                : syncState.reveal.hostOption === idx);
            const isCorrect = isRevealed && syncState.reveal?.correctIndex === idx;

            let cls =
              'border-[#E2E8F0] bg-white text-slate-800 hover:border-[#1E3A8A]/50 hover:bg-[#F8FAFC]';
            if (isRevealed) {
              if (isCorrect) {
                cls = 'border-[#059669] bg-emerald-50/70 text-slate-900';
              } else if (pickedByMe && !isCorrect) {
                cls = 'border-[#DC2626] bg-red-50/70 text-slate-900';
              } else {
                cls = 'border-[#E2E8F0] bg-slate-50/70 text-slate-500';
              }
            } else if (pickedByMe) {
              cls = 'border-[#1E3A8A] bg-[#1E3A8A]/5 text-slate-900 font-medium';
            }

            return (
              <button
                key={idx}
                type="button"
                disabled={myAnswered || isRevealed}
                onClick={() => handleSubmitAnswer(idx)}
                className={`flex w-full items-start gap-3 rounded-lg border p-3.5 text-left text-sm transition-colors duration-150 min-h-[48px] ${cls}`}
              >
                <span
                  className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-xs font-bold ${
                    isRevealed && isCorrect
                      ? 'border-[#059669] bg-[#059669] text-white'
                      : isRevealed && pickedByMe && !isCorrect
                      ? 'border-[#DC2626] bg-[#DC2626] text-white'
                      : pickedByMe
                      ? 'border-[#1E3A8A] bg-[#1E3A8A] text-white'
                      : 'border-[#E2E8F0] bg-[#F8FAFC] text-slate-700'
                  }`}
                >
                  {letters[idx]}
                </span>
                <span className="flex-1 leading-snug">{opt}</span>
                <div className="flex items-center gap-2 shrink-0 text-[11px] font-semibold">
                  {rivalPicked && (
                    <span className="text-slate-600">{rivalPlayer.name}</span>
                  )}
                  {isRevealed && isCorrect && (
                    <CheckCircle2 className="h-5 w-5 text-[#059669]" />
                  )}
                  {isRevealed && pickedByMe && !isCorrect && (
                    <XCircle className="h-5 w-5 text-[#DC2626]" />
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {/* Pass / Leave Blank button while playing */}
        {!isRevealed && !myAnswered && (
          <div className="mt-4 flex items-center justify-between border-t border-[#E2E8F0] pt-4">
            <span className="text-xs text-slate-500">
              {syncState.config.useInapPenalty
                ? 'Si dudas entre 4 opciones, dejar en blanco evita −0,33.'
                : 'Elige tu respuesta antes de que acabe el tiempo.'}
            </span>
            <button
              type="button"
              onClick={() => handleSubmitAnswer(-1)}
              className="rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Dejar en blanco (0,00)
            </button>
          </div>
        )}

        {!isRevealed && myAnswered && (
          <div className="mt-4 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] p-3 text-center text-xs font-medium text-slate-600">
            Respuesta bloqueada ({mySelected === -1 ? 'En blanco' : `Opción ${letters[mySelected ?? 0]}`}).
            Esperando a {rivalPlayer.name}...
          </div>
        )}

        {/* Reveal explanation & Next round */}
        {isRevealed && syncState.reveal && (
          <div className="mt-5 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-[#1E3A8A]">
                {syncState.reveal.articleRef}
              </span>
              <span className="text-slate-600">
                Correcta: <strong>{letters[syncState.reveal.correctIndex]}</strong>
              </span>
            </div>
            <p className="text-sm leading-relaxed text-slate-700">
              {syncState.reveal.explanation}
            </p>
            <div className="flex items-center justify-between pt-1">
              <button
                type="button"
                onClick={handleLeaveRoom}
                className="text-xs font-medium text-slate-500 hover:text-slate-800"
              >
                Abandonar sala
              </button>
              {role === 'host' ? (
                <button
                  type="button"
                  onClick={handleHostNextRound}
                  className="rounded-lg bg-[#1E3A8A] px-5 py-2 text-xs font-semibold text-white hover:bg-[#172E6E]"
                >
                  {syncState.questionIndex + 1 >= syncState.totalQuestions
                    ? 'Ver podio final'
                    : 'Siguiente pregunta'}
                </button>
              ) : (
                <span className="text-xs font-medium text-[#1E3A8A]">
                  Esperando a que {syncState.host.name} pase a la siguiente...
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
