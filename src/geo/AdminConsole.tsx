import './admin.css';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { generateTotpCode } from '../../convex/geo/identityVault';
import FaceImage from './FaceImage';
import { formatCh } from './types';

type CommHistoryItem = {
  _id: string;
  channel: string;
  direction: string;
  status: string;
  peerAddress?: string;
  maskedPeerAddress: string;
  deviceId?: string;
  createdAt: number;
  subject?: string;
  body: string;
  error?: string;
};

const listCharacterCommsRef = makeFunctionReference<
  'query',
  { token: string; channelNumber: number; limit?: number; includeSecrets?: boolean },
  { items: CommHistoryItem[] }
>('geo/realComms:listCharacterComms');

const queueCharacterSmsRef = makeFunctionReference<
  'mutation',
  { token: string; channelNumber: number; toPhone: string; body: string },
  { maskedPeerAddress: string }
>('geo/realComms:queueCharacterSms');

const sendCharacterGmailRef = makeFunctionReference<
  'action',
  {
    token: string;
    channelNumber: number;
    toEmail: string;
    subject?: string;
    body?: string;
    draftWithLlm?: boolean;
    prompt?: string;
    dryRun?: boolean;
  },
  { dryRun?: boolean; subject?: string; body?: string; email?: string; messageId?: string }
>('geo/realCommsNode:sendCharacterGmail');

const pollCharacterGmailInboxRef = makeFunctionReference<
  'action',
  { token: string; channelNumber: number; maxMessages?: number },
  { email: string; ingested: number; unseenTotal: number }
>('geo/realCommsNode:pollCharacterGmailInbox');

type RosterFilter =
  | 'all'
  | 'fully_connected'
  | 'missing_esim'
  | 'missing_gmail'
  | 'unconnected'
  | 'attention';

const PAGE_SIZE = 50;

function parseCsvLines(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split(',').map((cell) => cell.trim()));
}

export default function AdminConsole({
  initialChannel,
  onSelectChannel,
  onTuneChannel,
  onExit,
}: {
  initialChannel: number;
  onSelectChannel: (ch: number) => void;
  onTuneChannel: (ch: number) => void;
  onExit: () => void;
}) {
  const convex = useConvex();
  const [token, setToken] = useState(() => localStorage.getItem('aitown_admin_token') ?? '');
  const [tokenDraft, setTokenDraft] = useState(token);
  const tokenCheck = useQuery(api.geo.admin.checkToken, token ? { token } : 'skip');
  const unlocked = tokenCheck?.ok === true;

  const [hubFilter, setHubFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<RosterFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [selectedCh, setSelectedCh] = useState<number>(initialChannel || 1);
  const [revealSecrets, setRevealSecrets] = useState(false);

  const [showImportModal, setShowImportModal] = useState(false);
  const [showApiModal, setShowApiModal] = useState(false);
  const [flash, setFlash] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setOffset(0);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setOffset(0);
  }, [hubFilter, statusFilter]);

  const overview = useQuery(api.geo.admin.overview, unlocked ? { token } : 'skip');
  const roster = useQuery(
    api.geo.admin.listCharacters,
    unlocked
      ? {
          token,
          hubSlug: hubFilter || undefined,
          search: debouncedSearch || undefined,
          filter: statusFilter,
          limit: PAGE_SIZE,
          offset,
        }
      : 'skip',
  );
  const pool = useQuery(api.geo.admin.listPool, unlocked ? { token } : 'skip');
  const detail = useQuery(
    api.geo.admin.getCharacterConnection,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );
  const commsHistory = useQuery(
    listCharacterCommsRef,
    unlocked
      ? {
          token,
          channelNumber: selectedCh,
          limit: 20,
          includeSecrets: revealSecrets,
        }
      : 'skip',
  );

  const connectEsimMut = useMutation(api.geo.admin.connectEsim);
  const disconnectEsimMut = useMutation(api.geo.admin.disconnectEsim);
  const connectGmailMut = useMutation(api.geo.admin.connectGmail);
  const disconnectGmailMut = useMutation(api.geo.admin.disconnectGmail);
  const verifyGmailMut = useMutation(api.geo.admin.verifyGmailConnection);
  const importPoolMut = useMutation(api.geo.admin.importPool);
  const assignFromPoolMut = useMutation(api.geo.admin.assignFromPool);
  const queueSmsMut = useMutation(queueCharacterSmsRef);
  const sendGmailAct = useAction(sendCharacterGmailRef);
  const pollGmailAct = useAction(pollCharacterGmailInboxRef);

  // Selected character form state — eSIM
  const [esimForm, setEsimForm] = useState({
    carrier: '',
    phoneNumber: '',
    iccid: '',
    lpaUri: '',
    smdpAddress: '',
    matchingId: '',
    confirmationCode: '',
    eid: '',
    deviceId: '',
    planName: '',
    status: 'active',
    refillIntervalDays: '30',
    notes: '',
    reassign: false,
  });

  // Selected character form state — Gmail
  const [gmailForm, setGmailForm] = useState({
    email: '',
    warmupStatus: 'active',
    password: '',
    appPassword: '',
    totpSecret: '',
    recoveryEmail: '',
    recoveryPhone: '',
    oauthRefreshToken: '',
    localGuideLevel: '0',
    challengeCount: '0',
    proxyEndpoint: '',
    deviceId: '',
    notes: '',
    reassign: false,
  });

  const [emailDraft, setEmailDraft] = useState({
    toEmail: '',
    subject: '',
    body: '',
    prompt: '',
  });
  const [smsDraft, setSmsDraft] = useState({
    toPhone: '',
    body: '',
  });

  // Reset secret reveal & clear flash when switching characters
  useEffect(() => {
    setRevealSecrets(false);
    setFlash(null);
    setEmailDraft({ toEmail: '', subject: '', body: '', prompt: '' });
    setSmsDraft({ toPhone: '', body: '' });
  }, [selectedCh]);

  // Populate forms when detail changes
  useEffect(() => {
    if (!detail) return;
    const e = detail.esim;
    setEsimForm({
      carrier: e?.carrier ?? '',
      phoneNumber: e?.phoneNumber ?? '',
      iccid: e?.iccid ?? '',
      lpaUri: e?.lpaUri ?? '',
      smdpAddress: e?.smdpAddress ?? '',
      matchingId: e?.matchingId ?? '',
      confirmationCode: e?.confirmationCode ?? '',
      eid: e?.eid ?? '',
      deviceId: e?.deviceId ?? '',
      planName: e?.planName ?? '',
      status: e?.status ?? 'active',
      refillIntervalDays: e?.refillIntervalDays ? String(e.refillIntervalDays) : '30',
      notes: e?.notes ?? '',
      reassign: false,
    });

    const g = detail.gmail;
    setGmailForm({
      email: g?.email ?? '',
      warmupStatus: g?.warmupStatus ?? 'active',
      password: g?.password ?? '',
      appPassword: g?.appPassword ?? '',
      totpSecret: g?.totpSecret ?? '',
      recoveryEmail: g?.recoveryEmail ?? '',
      recoveryPhone: g?.recoveryPhone ?? '',
      oauthRefreshToken: g?.oauthRefreshToken ?? '',
      localGuideLevel: g?.localGuideLevel !== undefined ? String(g.localGuideLevel) : '0',
      challengeCount: g?.challengeCount !== undefined ? String(g.challengeCount) : '0',
      proxyEndpoint: g?.proxyEndpoint ?? '',
      deviceId: g?.deviceId ?? '',
      notes: g?.notes ?? '',
      reassign: false,
    });
  }, [
    detail?.character._id,
    detail?.esim?.updatedAt,
    detail?.gmail?.updatedAt,
    revealSecrets,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live 1-second TOTP ticker when TOTP secret is revealed or fetched via verify/totp
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [serverTotp, setServerTotp] = useState<{
    code: string;
    remainingSeconds: number;
    fetchedAt: number;
  } | null>(null);

  useEffect(() => {
    setServerTotp(null);
  }, [selectedCh]);

  useEffect(() => {
    if (!detail?.gmail?.hasTotpSecret && !gmailForm.totpSecret.trim()) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [detail?.gmail?.hasTotpSecret, gmailForm.totpSecret]);

  const liveTotp = useMemo(() => {
    const candidateSecret = gmailForm.totpSecret.trim() || detail?.gmail?.totpSecret;
    if (candidateSecret) {
      try {
        return generateTotpCode(candidateSecret, nowTick);
      } catch {
        return null;
      }
    }
    if (serverTotp) {
      const elapsed = Math.floor((nowTick - serverTotp.fetchedAt) / 1000);
      const rem = serverTotp.remainingSeconds - elapsed;
      if (rem > 0) {
        return { code: serverTotp.code, periodSeconds: 30, remainingSeconds: rem };
      }
    }
    return null;
  }, [gmailForm.totpSecret, detail?.gmail?.totpSecret, nowTick, serverTotp]);

  async function handleFetchTotpOnce() {
    setBusyAction('totp');
    setFlash(null);
    try {
      const res = await convex.query(api.geo.admin.generateTotp, {
        token,
        channelNumber: selectedCh,
        nowMs: Date.now(),
      });
      setServerTotp({
        code: res.code,
        remainingSeconds: res.remainingSeconds,
        fetchedAt: Date.now(),
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveEsim(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('esim');
    setFlash(null);
    try {
      const refill = Number(esimForm.refillIntervalDays);
      await connectEsimMut({
        token,
        channelNumber: selectedCh,
        carrier: esimForm.carrier,
        phoneNumber: esimForm.phoneNumber,
        iccid: esimForm.iccid || undefined,
        lpaUri: esimForm.lpaUri || undefined,
        smdpAddress: esimForm.smdpAddress || undefined,
        matchingId: esimForm.matchingId || undefined,
        confirmationCode: esimForm.confirmationCode || undefined,
        eid: esimForm.eid || undefined,
        deviceId: esimForm.deviceId || undefined,
        planName: esimForm.planName || undefined,
        status: esimForm.status,
        refillIntervalDays: Number.isFinite(refill) && refill > 0 ? refill : undefined,
        notes: esimForm.notes || undefined,
        reassign: esimForm.reassign,
      });
      setFlash({ kind: 'ok', text: `Connected real eSIM to ${formatCh(selectedCh)}.` });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnectEsim(mode: 'pool' | 'retire' | 'delete') {
    setBusyAction('esim-disc');
    setFlash(null);
    try {
      await disconnectEsimMut({ token, channelNumber: selectedCh, mode });
      setFlash({
        kind: 'ok',
        text:
          mode === 'pool'
            ? `Returned ${formatCh(selectedCh)} eSIM to unassigned pool.`
            : mode === 'retire'
              ? `Retired ${formatCh(selectedCh)} eSIM.`
              : `Deleted ${formatCh(selectedCh)} eSIM record.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveGmail(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('gmail');
    setFlash(null);
    try {
      const guideLvl = Number(gmailForm.localGuideLevel);
      const challenges = Number(gmailForm.challengeCount);
      await connectGmailMut({
        token,
        channelNumber: selectedCh,
        email: gmailForm.email,
        warmupStatus: gmailForm.warmupStatus,
        password: gmailForm.password ? gmailForm.password : undefined,
        appPassword: gmailForm.appPassword ? gmailForm.appPassword : undefined,
        totpSecret: gmailForm.totpSecret ? gmailForm.totpSecret : undefined,
        recoveryEmail: gmailForm.recoveryEmail || undefined,
        recoveryPhone: gmailForm.recoveryPhone || undefined,
        oauthRefreshToken: gmailForm.oauthRefreshToken ? gmailForm.oauthRefreshToken : undefined,
        localGuideLevel: Number.isFinite(guideLvl) ? guideLvl : undefined,
        challengeCount: Number.isFinite(challenges) ? challenges : undefined,
        proxyEndpoint: gmailForm.proxyEndpoint || undefined,
        deviceId: gmailForm.deviceId || undefined,
        notes: gmailForm.notes || undefined,
        reassign: gmailForm.reassign,
      });
      setFlash({ kind: 'ok', text: `Connected real Gmail account to ${formatCh(selectedCh)}.` });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnectGmail(mode: 'pool' | 'retire' | 'delete') {
    setBusyAction('gmail-disc');
    setFlash(null);
    try {
      await disconnectGmailMut({ token, channelNumber: selectedCh, mode });
      setFlash({
        kind: 'ok',
        text:
          mode === 'pool'
            ? `Returned ${formatCh(selectedCh)} Gmail to unassigned pool.`
            : mode === 'retire'
              ? `Retired ${formatCh(selectedCh)} Gmail.`
              : `Deleted ${formatCh(selectedCh)} Gmail record.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerifyGmail() {
    setBusyAction('verify');
    setFlash(null);
    try {
      const res = await verifyGmailMut({ token, channelNumber: selectedCh });
      if (res.totp) {
        setServerTotp({
          code: res.totp.code,
          remainingSeconds: res.totp.remainingSeconds,
          fetchedAt: Date.now(),
        });
      }
      setFlash({
        kind: 'ok',
        text: `Verified ${res.email}: state = ${res.verificationState}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAssignFromPool(opts: {
    esimId?: string;
    gmailId?: string;
    autoPick?: boolean;
  }) {
    setBusyAction('pool-assign');
    setFlash(null);
    try {
      const res = await assignFromPoolMut({
        token,
        channelNumber: selectedCh,
        ...opts,
      });
      const parts: string[] = [];
      if (res.esim) parts.push(`eSIM ${res.esim.maskedPhone}`);
      if (res.gmail) parts.push(`Gmail ${res.gmail.email}`);
      setFlash({
        kind: 'ok',
        text: `Assigned ${parts.join(' + ')} to ${formatCh(selectedCh)}.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleExportJson(withSecrets: boolean) {
    setBusyAction('export');
    setFlash(null);
    try {
      const bundle = await convex.query(api.geo.admin.exportBindings, {
        token,
        hubSlug: hubFilter || undefined,
        onlyConnected: true,
        includeSecrets: withSecrets,
      });
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: 'application/json',
      });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = href;
      a.download = `aitown-identities-${withSecrets ? 'secrets' : 'masked'}-${stamp}.json`;
      a.click();
      URL.revokeObjectURL(href);
      setFlash({
        kind: 'ok',
        text: `Exported ${bundle.count} connected character bindings (${withSecrets ? 'unmasked' : 'masked'}).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function copyText(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setFlash({ kind: 'ok', text: `Copied ${label} to clipboard.` });
    } catch {
      setFlash({ kind: 'err', text: `Clipboard write blocked by browser.` });
    }
  }

  async function handleSendGmail(mode: 'send' | 'llm-send' | 'dry-run') {
    if (!emailDraft.toEmail.trim()) {
      setFlash({ kind: 'err', text: 'Enter a recipient email address first.' });
      return;
    }
    setBusyAction(`email-${mode}`);
    setFlash(null);
    try {
      const res: any = await sendGmailAct({
        token,
        channelNumber: selectedCh,
        toEmail: emailDraft.toEmail.trim(),
        subject: emailDraft.subject.trim() || undefined,
        body: emailDraft.body.trim() || undefined,
        draftWithLlm: mode === 'llm-send' || mode === 'dry-run',
        prompt: emailDraft.prompt.trim() || undefined,
        dryRun: mode === 'dry-run',
      });
      if (res.dryRun) {
        setEmailDraft((prev) => ({
          ...prev,
          subject: res.subject ?? prev.subject,
          body: res.body ?? prev.body,
        }));
        setFlash({
          kind: 'ok',
          text: `Drafted email in ${detail?.character.name ?? formatCh(selectedCh)}'s voice. Review and click Send Real Email.`,
        });
      } else {
        setEmailDraft((prev) => ({ ...prev, body: '', prompt: '' }));
        setFlash({
          kind: 'ok',
          text: `Sent real Gmail from ${detail?.gmail?.email ?? formatCh(selectedCh)}.`,
        });
      }
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePollGmail() {
    setBusyAction('email-poll');
    setFlash(null);
    try {
      const res: any = await pollGmailAct({
        token,
        channelNumber: selectedCh,
        maxMessages: 5,
      });
      setFlash({
        kind: 'ok',
        text: `Polled ${res.email}: ${res.ingested} new unseen emails ingested (${res.unseenTotal} unseen in inbox).`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleQueueSms(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('sms-send');
    setFlash(null);
    try {
      const res = await queueSmsMut({
        token,
        channelNumber: selectedCh,
        toPhone: smsDraft.toPhone,
        body: smsDraft.body,
      });
      setSmsDraft((prev) => ({ ...prev, body: '' }));
      setFlash({
        kind: 'ok',
        text: `Queued real SMS to ${res.maskedPeerAddress} for phone-farm Gammu dispatch.`,
      });
    } catch (err) {
      setFlash({ kind: 'err', text: formatErr(err) });
    } finally {
      setBusyAction(null);
    }
  }

  if (!unlocked) {
    return (
      <div className="adm-shell">
        <div className="adm-lock-wrap">
          <div className="adm-lock-card">
            <div className="geo-kicker">aitown.tv · operator backend</div>
            <h2 className="geo-h2 serif" style={{ marginTop: 6 }}>
              Character eSIM &amp; Gmail Vault
            </h2>
            <p className="geo-blurb" style={{ fontSize: 13 }}>
              Connect each of the 1,620 Carolinas residents to a dedicated MNO/MVNO eSIM and a real
              Gmail account. Credentials live in isolated admin tables and are never returned to
              public TV viewers.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = tokenDraft.trim();
                if (!trimmed) return;
                localStorage.setItem('aitown_admin_token', trimmed);
                setToken(trimmed);
              }}
              style={{ display: 'flex', gap: 8, marginTop: 14 }}
            >
              <input
                type="password"
                className="adm-input mono"
                value={tokenDraft}
                onChange={(e) => setTokenDraft(e.target.value)}
                placeholder="ADMIN_TOKEN"
                autoComplete="off"
              />
              <button
                type="submit"
                className="geo-btn active"
                disabled={!tokenDraft.trim()}
                style={{ whiteSpace: 'nowrap' }}
              >
                Unlock Vault
              </button>
            </form>
            {tokenCheck && !tokenCheck.ok ? (
              <div className="adm-banner-msg err">{tokenCheck.reason}</div>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 16 }}>
              <span className="geo-hint" style={{ margin: 0 }}>
                Constant-time token check via Convex &amp; <span className="mono">/admin-api/*</span>
              </span>
              <button type="button" className="geo-btn" onClick={onExit}>
                Back to Live TV
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const esimEditing = !detail?.esim || revealSecrets;
  const gmailEditing = !detail?.gmail || revealSecrets;
  const totalRows = roster?.total ?? 0;
  const showingFrom = totalRows === 0 ? 0 : offset + 1;
  const showingTo = Math.min(offset + PAGE_SIZE, totalRows);

  return (
    <div className="adm-shell">
      <div className="adm-topbar">
        <div className="adm-kpis">
          <div className="adm-kpi accent">
            <span className="lbl">Paired (eSIM + Gmail)</span>
            <span className="val mono">
              {overview?.fullyConnected ?? 0}
              <span className="sub">/ {overview?.totalCharacters ?? 1620}</span>
            </span>
          </div>
          <div className="adm-kpi">
            <span className="lbl">Real eSIMs Bound</span>
            <span className="val mono">
              {overview?.esimConnected ?? 0}
              {overview?.recycleRiskEsims ? (
                <span className="sub" style={{ color: 'var(--warm)' }}>
                  {overview.recycleRiskEsims} refill due
                </span>
              ) : null}
            </span>
          </div>
          <div className="adm-kpi">
            <span className="lbl">Real Gmails Bound</span>
            <span className="val mono">
              {overview?.gmailConnected ?? 0}
              {overview?.challengedGmails ? (
                <span className="sub" style={{ color: '#f08c7a' }}>
                  {overview.challengedGmails} challenged
                </span>
              ) : null}
            </span>
          </div>
          <div className="adm-kpi">
            <span className="lbl">Unassigned Pool</span>
            <span className="val mono">
              {overview?.esimPoolUnassigned ?? 0}
              <span className="sub">eSIM ·</span>
              {overview?.gmailPoolUnassigned ?? 0}
              <span className="sub">Gmail</span>
            </span>
          </div>
        </div>

        <div className="adm-actions">
          <button
            type="button"
            className="geo-btn active"
            onClick={() => setShowImportModal(true)}
          >
            Bulk Import Pool
          </button>
          <button
            type="button"
            className="geo-btn"
            disabled={busyAction === 'export'}
            onClick={() => handleExportJson(false)}
          >
            Export Masked JSON
          </button>
          <button
            type="button"
            className="geo-btn"
            onClick={() => setShowApiModal(true)}
          >
            REST API
          </button>
          <button
            type="button"
            className="geo-btn"
            onClick={() => {
              localStorage.removeItem('aitown_admin_token');
              setToken('');
              setTokenDraft('');
            }}
          >
            Lock
          </button>
          <button type="button" className="geo-btn" onClick={onExit}>
            Exit to TV
          </button>
        </div>
      </div>

      <div className="adm-workspace">
        {/* Left pane: 1,620-resident searchable/filterable roster */}
        <aside className="adm-roster">
          <div className="adm-roster-controls">
            <input
              className="adm-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search CH 0110, name, +1 phone, ICCID, Gmail..."
            />
            <select
              className="adm-select"
              value={hubFilter}
              onChange={(e) => setHubFilter(e.target.value)}
            >
              <option value="">
                All 15 towns ({overview?.fullyConnected ?? 0}/{overview?.totalCharacters ?? 1620}{' '}
                paired)
              </option>
              {(overview?.byHub ?? []).map((h) => (
                <option key={h.slug} value={h.slug}>
                  {h.name}, {h.state} — {h.fullyConnected}/{h.total} paired ({h.esimConnected} eSIM ·{' '}
                  {h.gmailConnected} Gmail)
                </option>
              ))}
            </select>
            <div className="adm-pills">
              {(
                [
                  ['all', 'All'],
                  ['fully_connected', 'Paired'],
                  ['missing_esim', 'No eSIM'],
                  ['missing_gmail', 'No Gmail'],
                  ['unconnected', 'Unconnected'],
                  ['attention', 'Attention'],
                ] as [RosterFilter, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`adm-pill${statusFilter === key ? ' active' : ''}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="adm-roster-list">
            {roster === undefined ? (
              <div className="geo-empty">Loading resident roster...</div>
            ) : roster.items.length === 0 ? (
              <div className="geo-empty">No characters match this filter.</div>
            ) : (
              roster.items.map((item) => {
                const ch = item.channelNumber ?? 1;
                const isSelected = ch === selectedCh;
                return (
                  <button
                    key={item.character._id}
                    type="button"
                    className={`adm-row${isSelected ? ' selected' : ''}`}
                    onClick={() => {
                      setSelectedCh(ch);
                      onSelectChannel(ch);
                    }}
                  >
                    <FaceImage
                      channelNumber={ch}
                      fallback={item.character.avatar}
                      color={item.character.color}
                      size={38}
                    />
                    <div className="adm-row-main">
                      <div className="adm-row-top">
                        <span className="adm-row-name">{item.character.name}</span>
                        <span className="adm-row-ch mono">{formatCh(ch)}</span>
                      </div>
                      <div className="adm-row-sub">
                        {item.character.hubName} · {item.character.role}
                      </div>
                      <div className="adm-row-badges">
                        {item.esim ? (
                          <span
                            className={`adm-badge ${item.esim.status === 'active' || item.esim.status === 'provisioned' ? 'ok' : 'warn'}`}
                          >
                            eSIM · {item.esim.maskedPhone}
                          </span>
                        ) : (
                          <span className="adm-badge">No eSIM</span>
                        )}
                        {item.gmail ? (
                          <span
                            className={`adm-badge ${
                              item.gmail.warmupStatus === 'active' ||
                              item.gmail.warmupStatus === 'warming'
                                ? 'ok'
                                : 'err'
                            }`}
                          >
                            Gmail · {item.gmail.maskedEmail}
                          </span>
                        ) : (
                          <span className="adm-badge">No Gmail</span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          <div className="adm-roster-foot">
            <span className="mono">
              {showingFrom}–{showingTo} of {totalRows}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="geo-btn"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                Prev
              </button>
              <button
                type="button"
                className="geo-btn"
                disabled={offset + PAGE_SIZE >= totalRows}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
              </button>
            </div>
          </div>
        </aside>

        {/* Right pane: Selected character eSIM + Gmail connection inspector */}
        <section className="adm-detail">
          {!detail ? (
            <div className="geo-empty">Loading {formatCh(selectedCh)} connection vault...</div>
          ) : (
            <>
              <div className="adm-char-banner">
                <div className="adm-char-id">
                  <FaceImage
                    channelNumber={selectedCh}
                    fallback={detail.character.avatar}
                    color={detail.character.color}
                    size={56}
                  />
                  <div>
                    <div className="geo-kicker">
                      {formatCh(selectedCh)} · {detail.character.hubName} (idx{' '}
                      {detail.character.idx})
                    </div>
                    <h2 className="adm-char-title serif">{detail.character.name}</h2>
                    <div className="geo-sub">
                      {detail.character.age} · {detail.character.role} at{' '}
                      {detail.character.workplace}
                    </div>
                  </div>
                </div>

                <div className="adm-banner-btns">
                  <button
                    type="button"
                    className={`geo-btn${revealSecrets ? ' active' : ''}`}
                    onClick={() => setRevealSecrets((v) => !v)}
                  >
                    {revealSecrets ? 'Hide Secrets' : 'Reveal & Edit Secrets'}
                  </button>
                  <button
                    type="button"
                    className="geo-btn"
                    disabled={
                      busyAction === 'pool-assign' ||
                      (Boolean(detail.esim) && Boolean(detail.gmail)) ||
                      ((pool?.esims.length ?? 0) === 0 && (pool?.gmails.length ?? 0) === 0)
                    }
                    onClick={() => handleAssignFromPool({ autoPick: true })}
                    title="Bind oldest unassigned eSIM and/or Gmail from pool"
                  >
                    Auto-Assign from Pool
                  </button>
                  <button
                    type="button"
                    className="geo-btn"
                    onClick={() => onTuneChannel(selectedCh)}
                  >
                    Watch {formatCh(selectedCh)} Live
                  </button>
                </div>
              </div>

              {flash ? <div className={`adm-banner-msg ${flash.kind}`}>{flash.text}</div> : null}

              <div className="adm-cards-grid">
                {/* ==================== REAL ESIM CARD ==================== */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <div className="adm-card-title">Real eSIM Line</div>
                      <div className="geo-hint" style={{ margin: 0 }}>
                        NANP E.164 mobile number + GSMA LPA activation profile (VOIP blocked)
                      </div>
                    </div>
                    {detail.esim ? (
                      <span
                        className={`adm-badge ${
                          detail.esim.status === 'active' || detail.esim.status === 'provisioned'
                            ? 'ok'
                            : 'warn'
                        }`}
                      >
                        {detail.esim.status}
                      </span>
                    ) : (
                      <span className="adm-badge">unconnected</span>
                    )}
                  </div>

                  {!detail.esim && pool && pool.esims.length > 0 ? (
                    <div className="adm-field">
                      <label>Quick-assign from unassigned eSIM pool ({pool.esims.length})</label>
                      <select
                        className="adm-select"
                        defaultValue=""
                        onChange={(ev) => {
                          if (ev.target.value) {
                            void handleAssignFromPool({ esimId: ev.target.value });
                            ev.target.value = '';
                          }
                        }}
                      >
                        <option value="">Choose pooled eSIM...</option>
                        {pool.esims.map((pe) => (
                          <option key={pe._id} value={pe._id}>
                            {pe.carrier} · {pe.maskedPhone}
                            {pe.maskedIccid ? ` · ${pe.maskedIccid}` : ''}
                            {pe.planName ? ` (${pe.planName})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {detail.esim && !esimEditing ? (
                    <>
                      <div className="adm-summary-box">
                        <div className="adm-kv">
                          <span className="k">Carrier</span>
                          <span className="v">{detail.esim.carrier}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Mobile Number</span>
                          <span className="v mono">{detail.esim.maskedPhone}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">ICCID</span>
                          <span className="v mono">{detail.esim.maskedIccid ?? '—'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">LPA Profile</span>
                          <span className="v mono">{detail.esim.maskedLpaUri ?? '—'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Device / Slot</span>
                          <span className="v mono">{detail.esim.deviceId ?? '—'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Plan / Refill</span>
                          <span className="v">
                            {detail.esim.planName ?? '—'}
                            {detail.esim.refillIntervalDays
                              ? ` · every ${detail.esim.refillIntervalDays}d`
                              : ''}
                          </span>
                        </div>
                      </div>
                      <div className="adm-btn-row">
                        <button
                          type="button"
                          className="geo-btn active"
                          onClick={() => setRevealSecrets(true)}
                        >
                          Unlock Fields to Edit
                        </button>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction === 'esim-disc'}
                          onClick={() => handleDisconnectEsim('pool')}
                        >
                          Return to Pool
                        </button>
                        <button
                          type="button"
                          className="adm-btn-danger"
                          disabled={busyAction === 'esim-disc'}
                          onClick={() => handleDisconnectEsim('retire')}
                        >
                          Retire Line
                        </button>
                      </div>
                    </>
                  ) : (
                    <form onSubmit={handleSaveEsim} className="adm-field-grid">
                      <div className="adm-field">
                        <label>Carrier (MNO / MVNO) *</label>
                        <input
                          className="adm-input"
                          required
                          value={esimForm.carrier}
                          onChange={(e) => setEsimForm({ ...esimForm, carrier: e.target.value })}
                          placeholder="US Mobile (Warp), T-Mobile, Mint..."
                        />
                      </div>
                      <div className="adm-field">
                        <label>Mobile Number (+1 NANP) *</label>
                        <input
                          className="adm-input mono"
                          required
                          value={esimForm.phoneNumber}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, phoneNumber: e.target.value })
                          }
                          placeholder="+17045550244"
                        />
                      </div>
                      <div className="adm-field">
                        <label>ICCID (18–22 digits, starts with 89)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.iccid}
                          onChange={(e) => setEsimForm({ ...esimForm, iccid: e.target.value })}
                          placeholder="89014103211118910720"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Status</label>
                        <select
                          className="adm-select"
                          value={esimForm.status}
                          onChange={(e) => setEsimForm({ ...esimForm, status: e.target.value })}
                        >
                          <option value="active">active</option>
                          <option value="provisioned">provisioned</option>
                          <option value="suspended">suspended</option>
                          <option value="recycled">recycled</option>
                          <option value="retired">retired</option>
                        </select>
                      </div>
                      <div className="adm-field full">
                        <label>
                          GSMA LPA Activation URI (LPA:1$&lt;smdp&gt;$&lt;matchingId&gt;)
                        </label>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <input
                            className="adm-input mono"
                            value={esimForm.lpaUri}
                            onChange={(e) => setEsimForm({ ...esimForm, lpaUri: e.target.value })}
                            placeholder="LPA:1$rsp.truphone.com$MATCH-CODE"
                          />
                          {esimForm.lpaUri ? (
                            <button
                              type="button"
                              className="geo-btn"
                              onClick={() => copyText('LPA URI', esimForm.lpaUri)}
                            >
                              Copy
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <div className="adm-field">
                        <label>SM-DP+ Host (if no full LPA URI)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.smdpAddress}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, smdpAddress: e.target.value })
                          }
                          placeholder="rsp.truphone.com"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Matching ID (if no full LPA URI)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.matchingId}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, matchingId: e.target.value })
                          }
                          placeholder="Activation matching ID"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Confirmation Code (optional)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.confirmationCode}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, confirmationCode: e.target.value })
                          }
                          placeholder="PIN / confirmation code"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Device Slot / Hardware ID</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.deviceId}
                          onChange={(e) => setEsimForm({ ...esimForm, deviceId: e.target.value })}
                          placeholder="pixel7-slot04"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Plan Name</label>
                        <input
                          className="adm-input"
                          value={esimForm.planName}
                          onChange={(e) => setEsimForm({ ...esimForm, planName: e.target.value })}
                          placeholder="Unlimited Starter / Light Plan"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Refill Cycle (days)</label>
                        <input
                          className="adm-input mono"
                          type="number"
                          min={1}
                          max={365}
                          value={esimForm.refillIntervalDays}
                          onChange={(e) =>
                            setEsimForm({ ...esimForm, refillIntervalDays: e.target.value })
                          }
                        />
                      </div>
                      <div className="adm-field full">
                        <label>32-Digit eUICC EID (optional)</label>
                        <input
                          className="adm-input mono"
                          value={esimForm.eid}
                          onChange={(e) => setEsimForm({ ...esimForm, eid: e.target.value })}
                          placeholder="89049032..."
                        />
                      </div>
                      <div className="adm-field full">
                        <label>Operator Notes</label>
                        <input
                          className="adm-input"
                          value={esimForm.notes}
                          onChange={(e) => setEsimForm({ ...esimForm, notes: e.target.value })}
                          placeholder="Port-in details, PIN, carrier account email..."
                        />
                      </div>
                      <div className="adm-field full">
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={esimForm.reassign}
                            onChange={(e) =>
                              setEsimForm({ ...esimForm, reassign: e.target.checked })
                            }
                          />
                          Transfer line if currently attached to another character
                        </label>
                      </div>
                      <div className="adm-field full adm-btn-row">
                        <button
                          type="submit"
                          className="geo-btn active"
                          disabled={busyAction === 'esim'}
                        >
                          {busyAction === 'esim'
                            ? 'Saving eSIM...'
                            : detail.esim
                              ? 'Update eSIM'
                              : 'Connect eSIM'}
                        </button>
                        {detail.esim ? (
                          <>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction === 'esim-disc'}
                              onClick={() => handleDisconnectEsim('pool')}
                            >
                              Return to Pool
                            </button>
                            <button
                              type="button"
                              className="adm-btn-danger"
                              disabled={busyAction === 'esim-disc'}
                              onClick={() => handleDisconnectEsim('delete')}
                            >
                              Delete Record
                            </button>
                          </>
                        ) : null}
                      </div>
                    </form>
                  )}
                </div>

                {/* ==================== REAL GMAIL CARD ==================== */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <div className="adm-card-title">Real Gmail / Google Account</div>
                      <div className="geo-hint" style={{ margin: 0 }}>
                        Inbox uniqueness, RFC 6238 2FA TOTP generator, app password &amp; recovery
                      </div>
                    </div>
                    {detail.gmail ? (
                      <span
                        className={`adm-badge ${
                          detail.gmail.warmupStatus === 'active' ||
                          detail.gmail.warmupStatus === 'warming'
                            ? 'ok'
                            : 'err'
                        }`}
                      >
                        {detail.gmail.warmupStatus}
                      </span>
                    ) : (
                      <span className="adm-badge">unconnected</span>
                    )}
                  </div>

                  {detail.gmail?.hasTotpSecret || liveTotp ? (
                    <div className="adm-totp-box">
                      <div>
                        <div className="geo-kicker">2FA Authenticator (RFC 6238)</div>
                        {liveTotp ? (
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                            <span className="adm-totp-code mono">{liveTotp.code}</span>
                            <span className="geo-hint mono" style={{ margin: 0 }}>
                              refreshes in {liveTotp.remainingSeconds}s
                            </span>
                          </div>
                        ) : (
                          <div className="geo-hint" style={{ margin: 0 }}>
                            TOTP seed stored — generate current 6-digit code on demand
                          </div>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {liveTotp ? (
                          <button
                            type="button"
                            className="geo-btn active"
                            onClick={() => copyText('6-digit TOTP code', liveTotp.code)}
                          >
                            Copy Code
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="geo-btn active"
                            disabled={busyAction === 'totp'}
                            onClick={handleFetchTotpOnce}
                          >
                            Get 2FA Code
                          </button>
                        )}
                      </div>
                    </div>
                  ) : null}

                  {!detail.gmail && pool && pool.gmails.length > 0 ? (
                    <div className="adm-field">
                      <label>Quick-assign from unassigned Gmail pool ({pool.gmails.length})</label>
                      <select
                        className="adm-select"
                        defaultValue=""
                        onChange={(ev) => {
                          if (ev.target.value) {
                            void handleAssignFromPool({ gmailId: ev.target.value });
                            ev.target.value = '';
                          }
                        }}
                      >
                        <option value="">Choose pooled Gmail...</option>
                        {pool.gmails.map((pg) => (
                          <option key={pg._id} value={pg._id}>
                            {pg.email} · {pg.verificationState ?? 'unverified'}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {detail.gmail && !gmailEditing ? (
                    <>
                      <div className="adm-summary-box">
                        <div className="adm-kv">
                          <span className="k">Gmail Address</span>
                          <span className="v mono">{detail.gmail.email}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Canonical Inbox</span>
                          <span className="v mono">{detail.gmail.inboxKey}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Stored Credentials</span>
                          <span className="v">
                            {[
                              detail.gmail.hasPassword ? 'Password' : null,
                              detail.gmail.hasAppPassword ? 'App Password' : null,
                              detail.gmail.hasTotpSecret ? 'TOTP 2FA' : null,
                              detail.gmail.hasOauthRefreshToken ? 'OAuth Token' : null,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'Address only'}
                          </span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Recovery Phone</span>
                          <span className="v mono">{detail.gmail.maskedRecoveryPhone ?? '—'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Recovery Email</span>
                          <span className="v mono">{detail.gmail.maskedRecoveryEmail ?? '—'}</span>
                        </div>
                        <div className="adm-kv">
                          <span className="k">Readiness / Proxy</span>
                          <span className="v mono">
                            {detail.gmail.verificationState ?? 'unverified'}
                            {detail.gmail.proxyEndpoint ? ` · ${detail.gmail.proxyEndpoint}` : ''}
                          </span>
                        </div>
                      </div>
                      <div className="adm-btn-row">
                        <button
                          type="button"
                          className="geo-btn active"
                          onClick={() => setRevealSecrets(true)}
                        >
                          Unlock Fields to Edit
                        </button>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction === 'verify'}
                          onClick={handleVerifyGmail}
                        >
                          Verify Readiness
                        </button>
                        <button
                          type="button"
                          className="geo-btn"
                          disabled={busyAction === 'gmail-disc'}
                          onClick={() => handleDisconnectGmail('pool')}
                        >
                          Return to Pool
                        </button>
                        <button
                          type="button"
                          className="adm-btn-danger"
                          disabled={busyAction === 'gmail-disc'}
                          onClick={() => handleDisconnectGmail('retire')}
                        >
                          Retire
                        </button>
                      </div>
                    </>
                  ) : (
                    <form onSubmit={handleSaveGmail} className="adm-field-grid">
                      <div className="adm-field">
                        <label>Gmail / Workspace Address *</label>
                        <input
                          className="adm-input mono"
                          type="email"
                          required
                          value={gmailForm.email}
                          onChange={(e) => setGmailForm({ ...gmailForm, email: e.target.value })}
                          placeholder="character.handle@gmail.com"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Warmup / Health Status</label>
                        <select
                          className="adm-select"
                          value={gmailForm.warmupStatus}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, warmupStatus: e.target.value })
                          }
                        >
                          <option value="active">active</option>
                          <option value="warming">warming</option>
                          <option value="challenged">challenged</option>
                          <option value="suspended">suspended</option>
                          <option value="retired">retired</option>
                        </select>
                      </div>
                      <div className="adm-field">
                        <label>
                          Account Password {detail.gmail?.hasPassword ? '(blank keeps current)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          type={revealSecrets ? 'text' : 'password'}
                          value={gmailForm.password}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, password: e.target.value })
                          }
                          placeholder="Account password"
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field">
                        <label>
                          16-Char App Password{' '}
                          {detail.gmail?.hasAppPassword ? '(blank keeps current)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          type={revealSecrets ? 'text' : 'password'}
                          value={gmailForm.appPassword}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, appPassword: e.target.value })
                          }
                          placeholder="abcd efgh ijkl mnop"
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field full">
                        <label>
                          Base32 2FA TOTP Secret (A–Z, 2–7; min 16 chars){' '}
                          {detail.gmail?.hasTotpSecret ? '(blank keeps current)' : ''}
                        </label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.totpSecret}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, totpSecret: e.target.value })
                          }
                          placeholder="JBSWY3DPEHPK3PXP..."
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Recovery Phone (blank auto-links character eSIM)</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.recoveryPhone}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, recoveryPhone: e.target.value })
                          }
                          placeholder={
                            detail.esim ? `Auto: ${detail.esim.maskedPhone}` : '+17045550244'
                          }
                        />
                      </div>
                      <div className="adm-field">
                        <label>Recovery Email</label>
                        <input
                          className="adm-input mono"
                          type="email"
                          value={gmailForm.recoveryEmail}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, recoveryEmail: e.target.value })
                          }
                          placeholder="recovery@domain.com"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Residential Proxy / Exit</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.proxyEndpoint}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, proxyEndpoint: e.target.value })
                          }
                          placeholder="socks5://192.168.0.111:1080"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Device ID / Browser Profile</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.deviceId}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, deviceId: e.target.value })
                          }
                          placeholder="pixel7-slot04"
                        />
                      </div>
                      <div className="adm-field">
                        <label>Local Guide Level (0–10)</label>
                        <input
                          className="adm-input mono"
                          type="number"
                          min={0}
                          max={10}
                          value={gmailForm.localGuideLevel}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, localGuideLevel: e.target.value })
                          }
                        />
                      </div>
                      <div className="adm-field">
                        <label>Challenge Count</label>
                        <input
                          className="adm-input mono"
                          type="number"
                          min={0}
                          value={gmailForm.challengeCount}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, challengeCount: e.target.value })
                          }
                        />
                      </div>
                      <div className="adm-field full">
                        <label>OAuth Refresh Token (optional)</label>
                        <input
                          className="adm-input mono"
                          value={gmailForm.oauthRefreshToken}
                          onChange={(e) =>
                            setGmailForm({ ...gmailForm, oauthRefreshToken: e.target.value })
                          }
                          placeholder="1//0g..."
                          autoComplete="off"
                        />
                      </div>
                      <div className="adm-field full">
                        <label>Operator Notes</label>
                        <input
                          className="adm-input"
                          value={gmailForm.notes}
                          onChange={(e) => setGmailForm({ ...gmailForm, notes: e.target.value })}
                          placeholder="Warmup history, creation date, YouTube/Maps status..."
                        />
                      </div>
                      <div className="adm-field full">
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={gmailForm.reassign}
                            onChange={(e) =>
                              setGmailForm({ ...gmailForm, reassign: e.target.checked })
                            }
                          />
                          Transfer account if currently attached to another character
                        </label>
                      </div>
                      <div className="adm-field full adm-btn-row">
                        <button
                          type="submit"
                          className="geo-btn active"
                          disabled={busyAction === 'gmail'}
                        >
                          {busyAction === 'gmail'
                            ? 'Saving Gmail...'
                            : detail.gmail
                              ? 'Update Gmail'
                              : 'Connect Gmail'}
                        </button>
                        {detail.gmail ? (
                          <>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction === 'verify'}
                              onClick={handleVerifyGmail}
                            >
                              Verify Readiness
                            </button>
                            <button
                              type="button"
                              className="geo-btn"
                              disabled={busyAction === 'gmail-disc'}
                              onClick={() => handleDisconnectGmail('pool')}
                            >
                              Return to Pool
                            </button>
                            <button
                              type="button"
                              className="adm-btn-danger"
                              disabled={busyAction === 'gmail-disc'}
                              onClick={() => handleDisconnectGmail('delete')}
                            >
                              Delete Record
                            </button>
                          </>
                        ) : null}
                      </div>
                    </form>
                  )}
                </div>
              </div>

              {/* ==================== LIVE REAL GMAIL & SMS COMMS ==================== */}
              <div className="adm-card adm-comms-card">
                <div className="adm-card-head">
                  <div>
                    <div className="adm-card-title">
                      Live Character Comms (Real Gmail SMTPS/IMAPS &amp; Phone-Farm SMS)
                    </div>
                    <div className="geo-hint" style={{ margin: 0 }}>
                      Outbound and inbound messages update character memories with automatic PII/OTP
                      scrubbing on public TV fields.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    {detail.gmail ? (
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={busyAction === 'email-poll'}
                        onClick={handlePollGmail}
                      >
                        {busyAction === 'email-poll' ? 'Polling IMAPS...' : 'Poll Gmail Inbox'}
                      </button>
                    ) : null}
                    <span className="adm-badge mono">
                      {(commsHistory?.items.length ?? 0)} messages
                    </span>
                  </div>
                </div>

                <div className="adm-comms-split">
                  {/* Gmail composer */}
                  <div className="adm-comms-pane">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <b style={{ fontSize: 12.5 }}>Send Real Gmail</b>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {detail.gmail ? detail.gmail.email : 'Connect Gmail first'}
                      </span>
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-to">To Email</label>
                      <input
                        id="adm-email-to"
                        className="adm-input mono"
                        type="email"
                        disabled={!detail.gmail}
                        value={emailDraft.toEmail}
                        onChange={(e) => setEmailDraft({ ...emailDraft, toEmail: e.target.value })}
                        placeholder="recipient@domain.com"
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-subject">Subject</label>
                      <input
                        id="adm-email-subject"
                        className="adm-input"
                        disabled={!detail.gmail}
                        value={emailDraft.subject}
                        onChange={(e) => setEmailDraft({ ...emailDraft, subject: e.target.value })}
                        placeholder={`Note from ${detail.character.name}`}
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-prompt">
                        Optional Character Prompt (for AI voice draft)
                      </label>
                      <input
                        id="adm-email-prompt"
                        className="adm-input"
                        disabled={!detail.gmail}
                        value={emailDraft.prompt}
                        onChange={(e) => setEmailDraft({ ...emailDraft, prompt: e.target.value })}
                        placeholder="Confirm Tuesday coffee meetup in Charlotte..."
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-email-body">Body</label>
                      <textarea
                        id="adm-email-body"
                        className="adm-textarea"
                        rows={3}
                        disabled={!detail.gmail}
                        value={emailDraft.body}
                        onChange={(e) => setEmailDraft({ ...emailDraft, body: e.target.value })}
                        placeholder="Plain-text message sent via smtp.gmail.com:465..."
                      />
                    </div>
                    <div className="adm-btn-row">
                      <button
                        type="button"
                        className="geo-btn active"
                        disabled={
                          !detail.gmail ||
                          !emailDraft.toEmail.trim() ||
                          !emailDraft.body.trim() ||
                          busyAction !== null
                        }
                        onClick={() => handleSendGmail('send')}
                      >
                        {busyAction === 'email-send' ? 'Sending SMTPS...' : 'Send Real Email'}
                      </button>
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={!detail.gmail || !emailDraft.toEmail.trim() || busyAction !== null}
                        onClick={() => handleSendGmail('dry-run')}
                      >
                        {busyAction === 'email-dry-run' ? 'Drafting...' : 'Draft in Voice'}
                      </button>
                      <button
                        type="button"
                        className="geo-btn"
                        disabled={
                          !detail.gmail ||
                          !emailDraft.toEmail.trim() ||
                          !emailDraft.prompt.trim() ||
                          busyAction !== null
                        }
                        onClick={() => handleSendGmail('llm-send')}
                      >
                        {busyAction === 'email-llm-send' ? 'Drafting & Sending...' : 'Draft & Send'}
                      </button>
                    </div>
                  </div>

                  {/* Real SMS composer */}
                  <form onSubmit={handleQueueSms} className="adm-comms-pane">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <b style={{ fontSize: 12.5 }}>Queue Real eSIM SMS</b>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {detail.esim ? detail.esim.maskedPhone : 'Connect eSIM first'}
                      </span>
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-sms-to">Recipient Mobile (+1 NANP, non-VOIP)</label>
                      <input
                        id="adm-sms-to"
                        className="adm-input mono"
                        required
                        disabled={!detail.esim}
                        value={smsDraft.toPhone}
                        onChange={(e) => setSmsDraft({ ...smsDraft, toPhone: e.target.value })}
                        placeholder="+17043429911"
                      />
                    </div>
                    <div className="adm-field">
                      <label htmlFor="adm-sms-body">
                        SMS Text (max 459 chars / 3 GSM-7 segments)
                      </label>
                      <textarea
                        id="adm-sms-body"
                        className="adm-textarea"
                        rows={5}
                        required
                        maxLength={459}
                        disabled={!detail.esim}
                        value={smsDraft.body}
                        onChange={(e) => setSmsDraft({ ...smsDraft, body: e.target.value })}
                        placeholder="Queued to /admin-api/comms/sms-outbox for phone-farm Gammu modem..."
                      />
                    </div>
                    <div className="adm-btn-row">
                      <button
                        type="submit"
                        className="geo-btn active"
                        disabled={
                          !detail.esim ||
                          !smsDraft.toPhone.trim() ||
                          !smsDraft.body.trim() ||
                          busyAction !== null
                        }
                      >
                        {busyAction === 'sms-send' ? 'Queueing...' : 'Queue Real SMS'}
                      </button>
                      <span className="geo-hint mono" style={{ margin: 0 }}>
                        {smsDraft.body.length}/459
                      </span>
                    </div>
                  </form>
                </div>

                <div className="adm-comms-log">
                  <div className="geo-kicker">
                    Recent Real-World Messages ({revealSecrets ? 'Unmasked' : 'PII Masked'})
                  </div>
                  {commsHistory === undefined ? (
                    <div className="geo-hint" style={{ margin: 0 }}>
                      Loading real-world message history...
                    </div>
                  ) : commsHistory.items.length === 0 ? (
                    <div className="geo-hint" style={{ margin: 0 }}>
                      No real emails or SMS messages recorded for {detail.character.name} yet.
                    </div>
                  ) : (
                    commsHistory.items.map((msg) => (
                      <div key={msg._id} className="adm-comm-row">
                        <div className="adm-comm-meta">
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            <span
                              className={`adm-badge ${
                                msg.status === 'sent' || msg.status === 'received'
                                  ? 'ok'
                                  : msg.status === 'failed'
                                    ? 'err'
                                    : 'warn'
                              }`}
                            >
                              {msg.channel} · {msg.direction} · {msg.status}
                            </span>
                            <span className="mono">
                              {revealSecrets && msg.peerAddress
                                ? msg.peerAddress
                                : msg.maskedPeerAddress}
                            </span>
                            {msg.deviceId ? (
                              <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                                ({msg.deviceId})
                              </span>
                            ) : null}
                          </div>
                          <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                            {new Date(msg.createdAt).toLocaleString()}
                          </span>
                        </div>
                        {msg.subject ? (
                          <div style={{ fontWeight: 600 }}>{msg.subject}</div>
                        ) : null}
                        <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>
                          {msg.body}
                        </div>
                        {msg.error ? (
                          <div className="mono" style={{ color: '#f08c7a', fontSize: 11 }}>
                            Error: {msg.error}
                          </div>
                        ) : null}
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Redacted Character Audit Trail */}
              <div className="adm-audit-list">
                <div className="geo-kicker" style={{ marginBottom: 8 }}>
                  Audit Trail (Secrets Redacted) · {detail.auditLog.length} events
                </div>
                {detail.auditLog.length === 0 ? (
                  <div className="geo-hint" style={{ margin: 0 }}>
                    No identity changes recorded for {detail.character.name} yet.
                  </div>
                ) : (
                  detail.auditLog.map((entry) => (
                    <div key={entry._id} className="adm-audit-item">
                      <div>
                        <b className="mono">{entry.action}</b>{' '}
                        <span className="mono" style={{ color: 'var(--muted)', fontSize: 11 }}>
                          {JSON.stringify(entry.details)}
                        </span>
                      </div>
                      <span className="mono" style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                        {new Date(entry.createdAt).toLocaleString()}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {showImportModal ? (
        <BulkImportModal
          onClose={() => setShowImportModal(false)}
          onSubmit={async (payload) => {
            const res = await importPoolMut({ token, ...payload });
            setFlash({
              kind: 'ok',
              text: `Imported ${res.esimsImported} eSIMs and ${res.gmailsImported} Gmails (${res.boundCharacters} directly bound to characters).`,
            });
            setShowImportModal(false);
          }}
        />
      ) : null}

      {showApiModal ? (
        <ApiReferenceModal
          selectedCh={selectedCh}
          onExportWithSecrets={() => {
            setShowApiModal(false);
            void handleExportJson(true);
          }}
          onClose={() => setShowApiModal(false)}
        />
      ) : null}
    </div>
  );
}

function BulkImportModal({
  onClose,
  onSubmit,
}: {
  onClose: () => void;
  onSubmit: (payload: { esims?: any[]; gmails?: any[] }) => Promise<void>;
}) {
  const [format, setFormat] = useState<'json' | 'esim_csv' | 'gmail_csv'>('json');
  const [raw, setRaw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleRun(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      if (format === 'json') {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('JSON root must be { "esims": [...], "gmails": [...] }');
        }
        await onSubmit({
          esims: Array.isArray(parsed.esims) ? parsed.esims : undefined,
          gmails: Array.isArray(parsed.gmails) ? parsed.gmails : undefined,
        });
      } else if (format === 'esim_csv') {
        const rows = parseCsvLines(raw);
        const esims = rows
          .filter((r) => r[0]?.toLowerCase() !== 'carrier')
          .map((r) => ({
            carrier: r[0] ?? '',
            phoneNumber: r[1] ?? '',
            iccid: r[2] || undefined,
            lpaUri: r[3] || undefined,
            deviceId: r[4] || undefined,
            channelNumber: r[5] ? Number(r[5]) : undefined,
          }));
        await onSubmit({ esims });
      } else {
        const rows = parseCsvLines(raw);
        const gmails = rows
          .filter((r) => r[0]?.toLowerCase() !== 'email')
          .map((r) => ({
            email: r[0] ?? '',
            password: r[1] || undefined,
            appPassword: r[2] || undefined,
            totpSecret: r[3] || undefined,
            recoveryEmail: r[4] || undefined,
            channelNumber: r[5] ? Number(r[5]) : undefined,
          }));
        await onSubmit({ gmails });
      }
    } catch (ex) {
      setErr(formatErr(ex));
    } finally {
      setBusy(false);
    }
  }

  const placeholder =
    format === 'json'
      ? `{\n  "esims": [\n    { "carrier": "US Mobile (Warp)", "phoneNumber": "+17045550244", "iccid": "89014103211118910720", "lpaUri": "LPA:1$rsp.truphone.com$MATCH-01", "channelNumber": 110 }\n  ],\n  "gmails": [\n    { "email": "resident.ch110@gmail.com", "password": "...", "totpSecret": "JBSWY3DPEHPK3PXP", "channelNumber": 110 }\n  ]\n}`
      : format === 'esim_csv'
        ? `# carrier,phoneNumber,iccid,lpaUri,deviceId,channelNumber(optional)\nUS Mobile (Warp),+17045550244,89014103211118910720,LPA:1$rsp.truphone.com$MATCH1,pixel7-01,110`
        : `# email,password,appPassword,totpSecret,recoveryEmail,channelNumber(optional)\nresident.ch110@gmail.com,Pass123,abcd efgh ijkl mnop,JBSWY3DPEHPK3PXP,ops@mikee.ai,110`;

  return (
    <div className="adm-modal-scrim" onClick={onClose}>
      <div className="adm-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="geo-kicker">Batch Provisioning (up to 250 items / call)</div>
            <h3 className="geo-h2 serif" style={{ margin: '4px 0 0' }}>
              Import Real eSIMs &amp; Gmails
            </h3>
          </div>
          <button type="button" className="geo-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="geo-hint">
          Omit <span className="mono">channelNumber</span> to load inventory into the unassigned
          pool, or include <span className="mono">channelNumber</span> (1–1620) to bind directly.
        </p>

        <div className="adm-pills" style={{ marginBottom: 10 }}>
          <button
            type="button"
            className={`adm-pill${format === 'json' ? ' active' : ''}`}
            onClick={() => setFormat('json')}
          >
            JSON Bundle
          </button>
          <button
            type="button"
            className={`adm-pill${format === 'esim_csv' ? ' active' : ''}`}
            onClick={() => setFormat('esim_csv')}
          >
            eSIM CSV
          </button>
          <button
            type="button"
            className={`adm-pill${format === 'gmail_csv' ? ' active' : ''}`}
            onClick={() => setFormat('gmail_csv')}
          >
            Gmail CSV
          </button>
        </div>

        <form onSubmit={handleRun}>
          <textarea
            className="adm-textarea mono"
            rows={11}
            required
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            placeholder={placeholder}
          />
          {err ? <div className="adm-banner-msg err">{err}</div> : null}
          <div className="adm-btn-row" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
            <button type="button" className="geo-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="geo-btn active" disabled={busy || !raw.trim()}>
              {busy ? 'Importing...' : 'Validate & Import'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ApiReferenceModal({
  selectedCh,
  onExportWithSecrets,
  onClose,
}: {
  selectedCh: number;
  onExportWithSecrets: () => void;
  onClose: () => void;
}) {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://aitown.tv';
  const snippet = `# 1. Fleet overview
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/overview"

# 2. Connect real eSIM to CH ${selectedCh}
curl -sS -X POST "${origin}/admin-api/characters/esim" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"carrier":"US Mobile (Warp)","phoneNumber":"+17045550244","lpaUri":"LPA:1$rsp.truphone.com$MATCH"}'

# 3. Connect real Gmail + TOTP seed to CH ${selectedCh}
curl -sS -X POST "${origin}/admin-api/characters/gmail" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"email":"resident@gmail.com","totpSecret":"JBSWY3DPEHPK3PXP"}'

# 4. Generate live 6-digit RFC 6238 2FA code for CH ${selectedCh}
curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" "${origin}/admin-api/characters/totp?ch=${selectedCh}"

# 5. Send real Gmail (SMTPS) or poll inbox (IMAPS) for CH ${selectedCh}
curl -sS -X POST "${origin}/admin-api/comms/email/send" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"toEmail":"peer@domain.com","subject":"Hello","body":"Hi from AI Town"}'
curl -sS -X POST "${origin}/admin-api/comms/email/poll?ch=${selectedCh}" -H "Authorization: Bearer $ADMIN_TOKEN"

# 6. Queue real SMS & claim outbox from phone-farm Gammu bridge
curl -sS -X POST "${origin}/admin-api/comms/sms/send" \\
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \\
  -d '{"channelNumber":${selectedCh},"toPhone":"+17043429911","body":"On my way"}'
curl -sS -X POST "${origin}/admin-api/comms/sms-claim" -H "Authorization: Bearer $ADMIN_TOKEN"`;

  return (
    <div className="adm-modal-scrim" onClick={onClose}>
      <div className="adm-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="geo-kicker">Phone-Farm &amp; CLI Automation</div>
            <h3 className="geo-h2 serif" style={{ margin: '4px 0 0' }}>
              Authenticated REST Endpoints
            </h3>
          </div>
          <button type="button" className="geo-btn" onClick={onClose}>
            Close
          </button>
        </div>
        <pre
          className="mono"
          style={{
            background: '#0b0d0f',
            border: '1px solid var(--line)',
            borderRadius: 10,
            padding: 14,
            fontSize: 11.5,
            overflowX: 'auto',
            lineHeight: 1.55,
            marginTop: 12,
          }}
        >
          {snippet}
        </pre>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginTop: 14,
          }}
        >
          <button type="button" className="adm-btn-danger" onClick={onExportWithSecrets}>
            Download Full Backup JSON (Includes Secrets)
          </button>
          <button type="button" className="geo-btn active" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

function formatErr(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/^\[CONVEX [^\]]+\]\s*/i, '')
    .replace(/^Uncaught Error:\s*/i, '')
    .split('\n')[0]
    .slice(0, 260);
}
