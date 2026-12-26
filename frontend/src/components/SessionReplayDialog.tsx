import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import { api, type ApiKeyItem, type SessionMessageTree, type SessionRecord } from '../lib/api';
import { Dialog } from './Dialog';
import { Combobox } from './Combobox';
import { ModelPicker } from './ModelPicker';
import { SegGroup } from './SegGroup';
import { useI18n } from '../i18n/I18nContext';
import { FONT_MONO } from '../lib/fonts';
import { EMPTY_GATEWAY_MODELS, useGatewayModels } from '../lib/gateway-models';
import { formatSessionId, shortId } from '../lib/format';
import { userPromptsFromTree } from '../lib/session-replay';
import { CHAT_PROTOCOLS, CHAT_PROTOCOL_BY_ID, type ChatProtocolId } from '../lib/playground-protocols';
import { ICON_SIZE } from '../lib/icon-size';

/**
 * Everything the playground page needs to open a NEW conversation and replay
 * the picked session's prompts into it (see `runSessionReplay`). The dialog
 * only CONFIGURES a run; it owns no transcript and sends no request — the run
 * lands in the chat window as ordinary turns, so it can be continued, forked
 * and persisted like any other conversation.
 */
export interface SessionReplayStart {
  prompts: string[];
  /** Plaintext gateway key (one-shot reveal of the picked row). */
  key: string;
  /** Picked key row — the new conversation keeps it for later manual sends. */
  keyId: string;
  /** Addressable model id; `auto` when the picker was left empty. */
  model: string;
  protocol: ChatProtocolId;
  /** Title of the new conversation the run opens. */
  title: string;
}

export const SessionReplayDialog: React.FC<{
  onClose: () => void;
  /** A run in flight blocks starting another. */
  runActive: boolean;
  onStart: (start: SessionReplayStart) => void;
}> = ({ onClose, runActive, onStart }) => {
  const { t } = useI18n();
  const { data: gatewayModels } = useGatewayModels();
  // systemone rows are decision-wire only: no chat surface can run them.
  const models = useMemo(
    () => (gatewayModels ?? EMPTY_GATEWAY_MODELS).filter((m) => m.wire !== 'systemone'),
    [gatewayModels],
  );

  // ── sources ──
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [tree, setTree] = useState<SessionMessageTree | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [keyId, setKeyId] = useState('');
  const [revealedKey, setRevealedKey] = useState('');
  const [model, setModel] = useState('');
  const [protocol, setProtocol] = useState<ChatProtocolId>('openai-chat');
  /** Once the operator picks a wire by hand, a model change stops overriding it. */
  const protocolTouchedRef = useRef(false);

  useEffect(() => {
    let alive = true;
    api
      .getSessions({ limit: 100 })
      .then((r) => alive && setSessions(r.sessions))
      .catch(() => {});
    api
      .getApiKeys()
      .then((r) => {
        if (!alive) return;
        const enabled = r.keys.filter((k) => k.enabled);
        setKeys(enabled);
        setKeyId((prev) => prev || enabled[0]?.id || '');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Snapshot tree of the picked session. Null = no snapshot recorded (the
  // snapshot plane was off, or the session predates it) — replay is impossible,
  // and the dialog says so instead of presenting an empty picker.
  useEffect(() => {
    if (!sessionId) {
      setTree(null);
      return;
    }
    let alive = true;
    setTreeLoading(true);
    api
      .getSessionMessageTree(sessionId)
      .then((snap) => alive && setTree(snap))
      .catch(() => alive && setTree(null))
      .finally(() => alive && setTreeLoading(false));
    return () => {
      alive = false;
    };
  }, [sessionId]);

  const prompts = useMemo(() => (tree ? userPromptsFromTree(tree) : []), [tree]);

  // Seed model + wire from the picked session's last turn, so the replay runs
  // on the same model unless the operator says otherwise.
  useEffect(() => {
    if (runActive) return;
    const rec = sessions.find((s) => s.id === sessionId);
    if (!rec?.currentModel) return;
    const hit = models.find((m) => m.id === rec.currentModel);
    if (!hit) return;
    setModel((prev) => prev || rec.currentModel!);
    const wire = hit.wire && hit.wire in CHAT_PROTOCOL_BY_ID ? (hit.wire as ChatProtocolId) : undefined;
    if (wire && !protocolTouchedRef.current) setProtocol(wire);
  }, [sessions, models, sessionId, runActive]);

  // One-shot plaintext reveal — the wire needs the real key, the list is masked.
  useEffect(() => {
    if (!keyId) {
      setRevealedKey('');
      return;
    }
    let alive = true;
    api
      .revealApiKey(keyId)
      .then((r) => alive && setRevealedKey(r.key || ''))
      .catch(() => alive && setRevealedKey(''));
    return () => {
      alive = false;
    };
  }, [keyId]);

  const sessionOptions = sessions.map((s) => {
    const first = (s.firstUserMessage ?? '').replace(/\s+/g, ' ').trim();
    return {
      value: s.id,
      label: first ? (first.length > 80 ? `${first.slice(0, 80)}…` : first) : formatSessionId(s.id),
      meta: `${s.turnCount} · ${shortId(formatSessionId(s.id), 10)}`,
    };
  });
  const keyOptions = keys.map((k) => ({ value: k.id, label: k.name || shortId(k.id, 10) }));

  const promptLine =
    sessionId && !treeLoading
      ? prompts.length
        ? t('sessionReplay.promptCount', { n: prompts.length })
        : t('sessionReplay.noPrompts')
      : '';

  const canStart = Boolean(sessionId && tree && prompts.length && revealedKey) && !runActive;

  const fieldLabel: React.CSSProperties = { fontSize: 'var(--text-xs)', color: 'var(--text-dim)', fontWeight: 'var(--font-semibold)'};

  const start = () => {
    if (!canStart) return;
    onStart({
      prompts,
      key: revealedKey.trim(),
      keyId,
      model: model.trim() || 'auto',
      protocol,
      title: t('sessionReplay.runTitle', { id: shortId(formatSessionId(sessionId), 8) }),
    });
  };

  return (
    <Dialog
      title={t('sessionReplay.title')}
      subtitle={<div>{t('sessionReplay.hint')}</div>}
      onClose={onClose}
      closeLabel={t('common.close')}
      width={860}
      footerLeft={<span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{promptLine}</span>}
      footerRight={
        <button className="btn btn-primary" onClick={start} disabled={!canStart}>
          <Play size={ICON_SIZE['sm']} />
          <span>{t('sessionReplay.start')}</span>
        </button>
      }
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: '2 1 320px', minWidth: 240 }}>
          <label style={fieldLabel}>{t('sessionReplay.sessionLabel')}</label>
          <Combobox
            value={sessionId}
            onChange={(v) => {
              if (runActive) return;
              setSessionId(v);
            }}
            options={sessionOptions}
            placeholder={t('sessionReplay.pickSession')}
          />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: '1 1 200px', minWidth: 180 }}>
          <label style={fieldLabel}>{t('sessionReplay.keyLabel')}</label>
          <Combobox value={keyId} onChange={setKeyId} options={keyOptions} placeholder={t('sessionReplay.keyEmpty')} disabled={runActive} />
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: '2 1 320px', minWidth: 240 }}>
          <label style={fieldLabel}>{t('sessionReplay.modelLabel')}</label>
          <ModelPicker
            models={models}
            configBound={false}
            value={model}
            onChange={(v) => {
              setModel(v);
              const wire = models.find((m) => m.id === v)?.wire;
              if (!protocolTouchedRef.current && wire && wire in CHAT_PROTOCOL_BY_ID) setProtocol(wire as ChatProtocolId);
            }}
            placeholder="auto"
            disabled={runActive}
          />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label style={fieldLabel}>{t('sessionReplay.protocolLabel')}</label>
          <SegGroup
            value={protocol}
            onChange={(v) => {
              protocolTouchedRef.current = true;
              setProtocol(v as ChatProtocolId);
            }}
            size="sm"
            options={CHAT_PROTOCOLS.map((p) => ({
              value: p.id,
              label: p.id,
              disabled: runActive,
            }))}
          />
        </div>
      </div>

      {/* What is about to be sent — the actual extracted prompts, not a count,
          because harness-injection filtering is a judgement the operator must
          be able to check before spending N generations. */}
      {sessionId ? (
        treeLoading ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <Loader2 size={ICON_SIZE['sm']} style={{ animation: 'ocr-spin 0.8s linear infinite' }} />
          </div>
        ) : !tree ? (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('sessionReplay.noTranscript')}</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {tree.incomplete ? (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{t('sessionReplay.incomplete')}</div>
            ) : null}
            {prompts.length ? (
              <div
                style={{
                  maxHeight: 220,
                  overflowY: 'auto',
                  border: '1px solid var(--divider)',
                  borderRadius: 8,
                  padding: '6px 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  scrollbarGutter: 'stable',
                }}
              >
                {prompts.map((p, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, fontSize: 'var(--text-xs)', lineHeight: 'var(--leading-normal)'}}>
                    <span style={{ color: 'var(--text-dim)', fontFamily: FONT_MONO, flexShrink: 0 }}>{i + 1}.</span>
                    <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{p}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('sessionReplay.noPrompts')}</div>
            )}
          </div>
        )
      ) : (
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('sessionReplay.pickSession')}</div>
      )}
    </Dialog>
  );
};