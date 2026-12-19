import React, { memo, useEffect, useRef, useState } from 'react';
import type { ProviderId } from '@theteam/shared';

export interface MascotFreshHint {
  provider: ProviderId;
  tokens: number;
  pct: number;
  high: boolean;
}

export interface MascotEveningNudge {
  runsCount: number;
  workspaceCount: number;
  onOpenDaily: () => void;
  onOpenLab: () => void;
  onDismiss: () => void;
}

interface PixelMascotsProps {
  visible: boolean;
  isBusy: boolean;
  onStartRoundtable?: () => void;
  freshHint?: MascotFreshHint | null;
  onAcceptFreshHint?: () => void;
  onDismissFreshHint?: () => void;
  eveningNudge?: MascotEveningNudge | null;
}

type BuddyMood = 'idle' | 'walk' | 'sleep' | 'cuddle' | 'excited';
type BuddyName = 'claude' | 'iris' | 'codex';

interface SparkleParticle {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  life: number;
  kind: 'pixel' | 'heart' | 'zzz';
}

const PRISM_SPARK_COLORS = ['#4285F4', '#5CC6FC', '#9B72CB', '#EA4335', '#FBBC04', '#34D399'];

/**
 * Full multi-state TRIO pixel companions perched on the top-right rim of the Composer:
 * 1. Coral Claude Buddy
 * 2. Iris-Violet Antigravity / Gemini Cat Buddy
 * 3. Codex Fireball Sprite (inspired by Codex Desktop's `fireball` mascot!)
 *
 * Behaviors: autonomous strolling & turning, group cuddling with pixel hearts,
 * idle nap with floating Zzz, and excited hopping with rainbow prism sparkles.
 */
export const PixelMascots: React.FC<PixelMascotsProps> = memo(({
  visible,
  isBusy,
  onStartRoundtable,
  freshHint,
  onAcceptFreshHint,
  onDismissFreshHint,
  eveningNudge,
}) => {
  const [claudeX, setClaudeX] = useState(8);
  const [irisX, setIrisX] = useState(66);
  const [codexX, setCodexX] = useState(124);

  const [claudeDir, setClaudeDir] = useState<1 | -1>(1);
  const [irisDir, setIrisDir] = useState<1 | -1>(1);
  const [codexDir, setCodexDir] = useState<1 | -1>(-1);

  const [walkStep, setWalkStep] = useState(0);
  const [flameTick, setFlameTick] = useState(0);
  const [mood, setMood] = useState<BuddyMood>('idle');
  const [blink, setBlink] = useState(false);
  const [cheer, setCheer] = useState<string | null>(null);
  const [particles, setParticles] = useState<SparkleParticle[]>([]);

  const lastInteractionRef = useRef<number>(Date.now());
  const nextParticleId = useRef(1);
  const claudeXRef = useRef(8);
  const irisXRef = useRef(66);
  const codexXRef = useRef(124);
  const moodRef = useRef<BuddyMood>('idle');

  useEffect(() => {
    claudeXRef.current = claudeX;
  }, [claudeX]);
  useEffect(() => {
    irisXRef.current = irisX;
  }, [irisX]);
  useEffect(() => {
    codexXRef.current = codexX;
  }, [codexX]);
  useEffect(() => {
    moodRef.current = mood;
  }, [mood]);

  const spawnBurst = (originX: number, count: number, kind: SparkleParticle['kind'] = 'pixel') => {
    const created: SparkleParticle[] = Array.from({ length: count }, (_, i) => {
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * 1.4;
      const speed = kind === 'pixel' ? 18 + Math.random() * 26 : 10 + Math.random() * 8;
      return {
        id: nextParticleId.current++,
        x: originX + (Math.random() - 0.5) * 12,
        y: 8,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        color: PRISM_SPARK_COLORS[(i + Math.floor(Math.random() * PRISM_SPARK_COLORS.length)) % PRISM_SPARK_COLORS.length],
        life: 1,
        kind,
      };
    });
    setParticles((prev) => [...prev.slice(-28), ...created]);
  };

  // Subtle flame flicker for Codex Fireball buddy
  useEffect(() => {
    if (!visible) return;
    const id = setInterval(() => {
      if (!document.hidden && moodRef.current !== 'sleep') {
        setFlameTick((t) => (t + 1) % 2);
      }
    }, isBusy ? 180 : 480);
    return () => clearInterval(id);
  }, [visible, isBusy]);

  // Busy / streaming overrides mood into excited + emits periodic prism sparkles
  useEffect(() => {
    if (!visible) return;
    if (isBusy) {
      lastInteractionRef.current = Date.now();
      setMood('excited');
      const sparkTimer = setInterval(() => {
        if (!document.hidden) {
          spawnBurst(claudeXRef.current + 14, 2, 'pixel');
          spawnBurst(irisXRef.current + 13, 2, 'pixel');
          spawnBurst(codexXRef.current + 14, 2, 'pixel');
        }
      }, 450);
      return () => clearInterval(sparkTimer);
    } else {
      setMood('idle');
    }
  }, [visible, isBusy]);

  // Blinking timer
  useEffect(() => {
    if (!visible) return;
    const id = setInterval(() => {
      if (moodRef.current !== 'sleep') {
        setBlink(true);
        setTimeout(() => setBlink(false), 150);
      }
    }, 3900);
    return () => clearInterval(id);
  }, [visible]);

  // Autonomous trio behavior state machine (walk / huddle cuddle / sleep)
  useEffect(() => {
    if (!visible || isBusy) return;
    const brainTimer = setInterval(() => {
      if (document.hidden) return;
      const idleSec = (Date.now() - lastInteractionRef.current) / 1000;
      if (idleSec > 26) {
        setMood('sleep');
        spawnBurst(claudeXRef.current + 14, 1, 'zzz');
        spawnBurst(codexXRef.current + 14, 1, 'zzz');
        return;
      }

      const roll = Math.random();
      if (roll < 0.38) {
        // Stroll along the 196px rim without overlapping
        setMood('walk');
        const targetC = Math.round(Math.random() * 44);
        const targetI = Math.min(118, Math.max(targetC + 34, Math.round(48 + Math.random() * 58)));
        const targetX = Math.min(164, Math.max(targetI + 34, Math.round(108 + Math.random() * 56)));

        setClaudeDir(targetC >= claudeXRef.current ? 1 : -1);
        setIrisDir(targetI >= irisXRef.current ? 1 : -1);
        setCodexDir(targetX >= codexXRef.current ? 1 : -1);

        setClaudeX(targetC);
        setIrisX(targetI);
        setCodexX(targetX);
        setWalkStep((s) => s + 1);
        setTimeout(() => {
          if (moodRef.current === 'walk') setMood('idle');
        }, 1250);
      } else if (roll < 0.58) {
        // Group huddle & cuddle with pixel hearts!
        const base = Math.round(32 + Math.random() * 54);
        setClaudeDir(1);
        setIrisDir(Math.random() > 0.5 ? 1 : -1);
        setCodexDir(-1);
        setClaudeX(base);
        setIrisX(base + 27);
        setCodexX(base + 54);
        setMood('cuddle');
        spawnBurst(base + 28, 2, 'heart');
        spawnBurst(base + 54, 1, 'heart');
        setTimeout(() => {
          if (moodRef.current === 'cuddle') setMood('idle');
        }, 2500);
      } else {
        setMood('idle');
      }
    }, 3900);
    return () => clearInterval(brainTimer);
  }, [visible, isBusy]);

  // Particle simulation tick (only runs when particles exist -> 0fps idle!)
  useEffect(() => {
    if (particles.length === 0) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      setParticles((prev) =>
        prev
          .map((p) => ({
            ...p,
            x: p.x + p.vx * dt,
            y: p.y + p.vy * dt,
            vy: p.kind === 'pixel' ? p.vy + 24 * dt : p.vy - 4 * dt,
            life: p.life - dt * (p.kind === 'pixel' ? 1.3 : 0.65),
          }))
          .filter((p) => p.life > 0),
      );
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [particles.length > 0]);

  if (!visible) return null;

  const handlePoke = (who: BuddyName) => {
    lastInteractionRef.current = Date.now();
    const origin =
      who === 'claude' ? claudeX + 14 : who === 'iris' ? irisX + 13 : codexX + 14;
    spawnBurst(origin, 9, 'pixel');
    setMood('excited');
    setTimeout(() => {
      if (!isBusy) setMood('idle');
    }, 1100);

    const tips = isBusy
      ? ['三模型正在全速协作推理中 ⚡', '彩虹光粒充能中 ✨', '马上回复到群里!']
      : who === 'claude'
        ? ['要让我 @Gemini 一起讨论吗?', '点顶部头像可调具体模型与档位!', '随时准备写代码 ✨']
        : who === 'iris'
          ? ['随时可以发起全员圆桌!', '点右下角圆环看浅水试管!', '喵~ Gemini 随时就绪!']
          : ['Codex 小火球就位 🔥', '重构与边界测试交给我 ⚡', '试试 GPT-6.3-Astra Persist 推理!'];
    setCheer(tips[Math.floor(Math.random() * tips.length)]);
    setTimeout(() => setCheer(null), 2400);
  };

  const isSleeping = mood === 'sleep';
  const isExcited = mood === 'excited' || isBusy;
  const isWalking = mood === 'walk';

  const freshHintMeta = freshHint
    ? (() => {
        const k = Math.round(freshHint.tokens / 1000);
        if (freshHint.provider === 'gemini-local') {
          return {
            buddy: 'iris' as BuddyName,
            color: '#9B72CB',
            text: freshHint.high
              ? `喵！窗口 ${freshHint.pct}% 啦，建议下轮 Fresh 轻装吧~`
              : `喵~ 聊了 ${k}k 了，下轮 Fresh 续接更省心哦`,
          };
        }
        if (freshHint.provider === 'codex-local') {
          return {
            buddy: 'codex' as BuddyName,
            color: '#FB923C',
            text: freshHint.high
              ? `窗口 ${freshHint.pct}% 快热啦 🔥 建议下轮 Fresh！`
              : `上下文 ${k}k 啦，下轮要 Fresh 轻装上阵吗？`,
          };
        }
        return {
          buddy: 'claude' as BuddyName,
          color: '#E07A57',
          text: freshHint.high
            ? `快装满啦 (${freshHint.pct}%)，建议下轮 Fresh 轻装续接~`
            : `记了 ${k}k 啦，下轮要不要轻装 Fresh 一下？`,
        };
      })()
    : null;

  const handleAcceptFresh = () => {
    const origin =
      freshHintMeta?.buddy === 'claude'
        ? claudeXRef.current + 14
        : freshHintMeta?.buddy === 'iris'
          ? irisXRef.current + 14
          : codexXRef.current + 14;
    spawnBurst(origin, 10, 'pixel');
    setMood('excited');
    setTimeout(() => {
      if (!isBusy) setMood('idle');
    }, 1000);
    onAcceptFreshHint?.();
    setCheer('好嘞！下轮轻装 Fresh，发完自动回续聊 ✨');
    setTimeout(() => setCheer(null), 2600);
  };

  return (
    <div className="pointer-events-none absolute -top-[30px] right-4 z-20 h-[36px] w-[196px] select-none">
      {/* Speech Bubble: Poke Cheer takes brief priority; otherwise gentle Fresh whisper */}
      {cheer ? (
        <button
          type="button"
          onClick={() => onStartRoundtable?.()}
          className="pointer-events-auto animate-prism-pop absolute -top-9 right-0 whitespace-nowrap rounded-full border border-[var(--border-strong)] bg-[var(--bg-popover)] px-2.5 py-1 text-[10px] font-medium text-[var(--text-primary)] shadow-lg backdrop-blur-md"
        >
          {cheer}
        </button>
      ) : freshHintMeta ? (
        <div
          className={`pointer-events-auto animate-prism-pop absolute -top-10 right-0 flex items-center gap-1.5 whitespace-nowrap rounded-full border bg-[var(--bg-popover)] py-1 pl-2.5 pr-1.5 text-[11px] shadow-lg backdrop-blur-md ${
            freshHint?.high ? 'border-amber-500/45' : 'border-[var(--border-strong)]'
          }`}
        >
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{
              backgroundColor: freshHintMeta.color,
              boxShadow: `0 0 6px ${freshHintMeta.color}`,
            }}
          />
          <span className="font-medium text-[var(--text-primary)]">{freshHintMeta.text}</span>
          <button
            type="button"
            onClick={handleAcceptFresh}
            title="预约下轮轻装 Fresh 续接（自动保留 Spec / Memory / Handoff，发完自动恢复智能续聊）"
            className="rounded-full border border-[#5CC6FC]/40 bg-[#5CC6FC]/15 px-2 py-0.5 text-[10px] font-semibold text-[#5CC6FC] transition hover:bg-[#5CC6FC]/25"
          >
            下轮 Fresh
          </button>
          <button
            type="button"
            onClick={() => onDismissFreshHint?.()}
            title={freshHint?.high ? '本轮忽略提醒' : '先忽略，超过 70% 时再提醒'}
            className="rounded-full px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            忽略
          </button>
        </div>
      ) : eveningNudge ? (
        <div className="pointer-events-auto animate-prism-pop absolute -top-10 right-0 flex items-center gap-1.5 whitespace-nowrap rounded-full border border-amber-400/45 bg-[var(--bg-popover)] py-1 pl-2.5 pr-1.5 text-[11px] shadow-lg backdrop-blur-md">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{
              backgroundColor: '#FBBF24',
              boxShadow: '0 0 6px #FBBF24',
            }}
          />
          <span className="font-medium text-[var(--text-primary)]">
            🌙 21点啦，今天推进了 {eveningNudge.runsCount} 轮，要顺手整理复盘吗？
          </span>
          <button
            type="button"
            onClick={() => {
              spawnBurst(irisXRef.current + 14, 10, 'pixel');
              setMood('excited');
              setTimeout(() => {
                if (!isBusy) setMood('idle');
              }, 900);
              eveningNudge.onOpenDaily();
            }}
            className="rounded-full border border-amber-400/45 bg-amber-400/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-400/25"
          >
            今日总结
          </button>
          <button
            type="button"
            onClick={() => {
              spawnBurst(claudeXRef.current + 14, 10, 'pixel');
              eveningNudge.onOpenLab();
            }}
            className="rounded-full border border-emerald-400/40 bg-emerald-400/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 transition hover:bg-emerald-400/25"
          >
            实验本
          </button>
          <button
            type="button"
            onClick={() => eveningNudge.onDismiss()}
            title="今晚不再提醒"
            className="rounded-full px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            今晚忽略
          </button>
        </div>
      ) : null}

      {/* Rainbow Pixel Sparkles / Hearts / Zzz Particles */}
      {particles.map((p) => (
        <span
          key={p.id}
          style={{
            left: `${p.x}px`,
            top: `${p.y}px`,
            opacity: Math.max(0, p.life),
            color: p.kind === 'heart' ? '#FB7185' : p.kind === 'zzz' ? '#94A3B8' : p.color,
          }}
          className="pointer-events-none absolute font-mono text-[9px] font-bold leading-none"
        >
          {p.kind === 'heart' ? (
            '♥'
          ) : p.kind === 'zzz' ? (
            'z'
          ) : (
            <span
              className="block h-[3px] w-[3px] rounded-[0.5px]"
              style={{ background: p.color, boxShadow: `0 0 5px ${p.color}` }}
            />
          )}
        </span>
      ))}

      {/* Companion 1: Coral Pixel Claude Buddy */}
      <button
        type="button"
        onClick={() => handlePoke('claude')}
        title={`Claude 小伙伴 (${mood}) · 点击互动`}
        style={{
          transform: `translateX(${claudeX}px)`,
          transition: 'transform 1.05s cubic-bezier(0.22, 1.08, 0.36, 1)',
        }}
        className="pointer-events-auto absolute bottom-0 left-0 cursor-pointer"
      >
        <div
          className={
            isExcited
              ? 'animate-mascot-busy'
              : isSleeping
                ? 'translate-y-[2px] opacity-90'
                : 'animate-mascot-idle'
          }
          style={{ transform: `scaleX(${claudeDir})` }}
        >
          <svg
            width="28"
            height="26"
            viewBox="0 0 14 13"
            shapeRendering="crispEdges"
            className="drop-shadow-[0_3px_6px_rgba(0,0,0,0.45)]"
          >
            <rect x="6" y="0" width="2" height="1" fill="#FBBC04" opacity={isExcited ? 1 : 0.7} />
            <rect x="2" y="1" width="10" height="8" fill="#E07A57" />
            <rect x="3" y="1" width="8" height="1" fill="#F2A080" />
            <rect x="0" y={isExcited ? 3 : 5} width="2" height="2" fill="#E07A57" />
            <rect x="12" y={isExcited ? 3 : 5} width="2" height="2" fill="#E07A57" />
            {blink || isSleeping ? (
              <>
                <rect x="4" y="4" width="2" height="1" fill="#181920" />
                <rect x="8" y="4" width="2" height="1" fill="#181920" />
              </>
            ) : (
              <>
                <rect x="4" y="3" width="2" height="2" fill="#181920" />
                <rect x="8" y="3" width="2" height="2" fill="#181920" />
                <rect x="4" y="3" width="1" height="1" fill="#FFF" opacity="0.7" />
                <rect x="8" y="3" width="1" height="1" fill="#FFF" opacity="0.7" />
              </>
            )}
            <rect x="3" y="6" width="1" height="1" fill="#F5B49C" />
            <rect x="10" y="6" width="1" height="1" fill="#F5B49C" />
            <rect x="3" y={isWalking && walkStep % 2 === 0 ? 8 : 9} width="2" height="3" fill="#C96442" />
            <rect x="9" y={isWalking && walkStep % 2 === 1 ? 8 : 9} width="2" height="3" fill="#C96442" />
          </svg>
        </div>
      </button>

      {/* Companion 2: Iris-Violet Pixel Antigravity / Gemini Cat Buddy */}
      <button
        type="button"
        onClick={() => handlePoke('iris')}
        title={`Antigravity / Gemini 小伙伴 (${mood}) · 点击互动`}
        style={{
          transform: `translateX(${irisX}px)`,
          transition: 'transform 1.15s cubic-bezier(0.22, 1.08, 0.36, 1)',
        }}
        className="pointer-events-auto absolute bottom-0 left-0 cursor-pointer"
      >
        <div
          className={
            isExcited
              ? 'animate-mascot-busy'
              : isSleeping
                ? 'translate-y-[2px] opacity-90'
                : 'animate-mascot-idle'
          }
          style={{
            animationDelay: '0.22s',
            transform: `scaleX(${irisDir})`,
          }}
        >
          <svg
            width="26"
            height="26"
            viewBox="0 0 13 13"
            shapeRendering="crispEdges"
            className="drop-shadow-[0_3px_6px_rgba(0,0,0,0.45)]"
          >
            <rect x="2" y="0" width="2" height="2" fill="#9B72CB" />
            <rect x="9" y="0" width="2" height="2" fill="#9B72CB" />
            <rect x="2" y="1" width="1" height="1" fill="#C4A6EC" />
            <rect x="10" y="1" width="1" height="1" fill="#C4A6EC" />
            <rect x="2" y="2" width="9" height="7" fill="#8C67C8" />
            <rect x="3" y="2" width="7" height="1" fill="#B495E6" />
            <rect x="11" y={isExcited ? 4 : 6} width="2" height="2" fill="#7752B5" />
            {blink || isSleeping ? (
              <>
                <rect x="4" y="5" width="1" height="1" fill="#181920" />
                <rect x="8" y="5" width="1" height="1" fill="#181920" />
              </>
            ) : (
              <>
                <rect x="4" y="4" width="1" height="2" fill="#181920" />
                <rect x="8" y="4" width="1" height="2" fill="#181920" />
                <rect x="4" y="4" width="1" height="1" fill="#5CC6FC" opacity="0.9" />
                <rect x="8" y="4" width="1" height="1" fill="#5CC6FC" opacity="0.9" />
              </>
            )}
            <rect x="3" y={isWalking && walkStep % 2 === 1 ? 8 : 9} width="2" height="3" fill="#744FB3" />
            <rect x="8" y={isWalking && walkStep % 2 === 0 ? 8 : 9} width="2" height="3" fill="#744FB3" />
          </svg>
        </div>
      </button>

      {/* Companion 3: Codex Pixel Fireball Sprite (matching ~/.codex/config.toml selected-avatar-id = "fireball") */}
      <button
        type="button"
        onClick={() => handlePoke('codex')}
        title={`Codex 小火球 (${mood}) · 点击互动`}
        style={{
          transform: `translateX(${codexX}px)`,
          transition: 'transform 1.1s cubic-bezier(0.22, 1.08, 0.36, 1)',
        }}
        className="pointer-events-auto absolute bottom-0 left-0 cursor-pointer"
      >
        <div
          className={
            isExcited
              ? 'animate-mascot-busy'
              : isSleeping
                ? 'translate-y-[2px] opacity-90'
                : 'animate-mascot-idle'
          }
          style={{
            animationDelay: '0.44s',
            transform: `scaleX(${codexDir})`,
          }}
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 14 14"
            shapeRendering="crispEdges"
            className="drop-shadow-[0_3px_8px_rgba(251,146,60,0.45)]"
          >
            {/* Flickering Pixel Flame Crest */}
            <rect x={flameTick === 0 ? 6 : 7} y="0" width="2" height="1" fill="#FEF08A" />
            <rect x={flameTick === 0 ? 5 : 6} y="1" width="3" height="1" fill="#FACC15" />
            <rect x="4" y="2" width="6" height="1" fill="#FB923C" />
            <rect x={flameTick === 0 ? 3 : 2} y="3" width="2" height="1" fill="#F97316" />
            <rect x={flameTick === 0 ? 10 : 9} y="3" width="2" height="1" fill="#F97316" />

            {/* Fireball Round Pixel Body */}
            <rect x="3" y="3" width="8" height="7" fill="#F97316" />
            <rect x="2" y="4" width="10" height="5" fill="#FB923C" />
            {/* Inner Warm Golden Glow */}
            <rect x="4" y="4" width="6" height="5" fill="#FDBA74" />
            <rect x="5" y="4" width="4" height="2" fill="#FEF08A" opacity="0.85" />
            {/* Side Sparks when excited */}
            {isExcited && (
              <>
                <rect x="0" y="5" width="1" height="2" fill="#38BDF8" />
                <rect x="13" y="4" width="1" height="2" fill="#34D399" />
              </>
            )}

            {/* Eyes */}
            {blink || isSleeping ? (
              <>
                <rect x="4" y="6" width="2" height="1" fill="#181920" />
                <rect x="8" y="6" width="2" height="1" fill="#181920" />
              </>
            ) : (
              <>
                <rect x="4" y="5" width="2" height="2" fill="#181920" />
                <rect x="8" y="5" width="2" height="2" fill="#181920" />
                <rect x="4" y="5" width="1" height="1" fill="#FFFFFF" />
                <rect x="8" y="5" width="1" height="1" fill="#FFFFFF" />
              </>
            )}
            {/* Cute Blush Cheeks */}
            <rect x="3" y="7" width="1" height="1" fill="#EF4444" opacity="0.7" />
            <rect x="10" y="7" width="1" height="1" fill="#EF4444" opacity="0.7" />

            {/* Little Feet */}
            <rect x="4" y={isWalking && walkStep % 2 === 0 ? 9 : 10} width="2" height="3" fill="#EA580C" />
            <rect x="8" y={isWalking && walkStep % 2 === 1 ? 9 : 10} width="2" height="3" fill="#EA580C" />
          </svg>
        </div>
      </button>
    </div>
  );
});
PixelMascots.displayName = 'PixelMascots';
