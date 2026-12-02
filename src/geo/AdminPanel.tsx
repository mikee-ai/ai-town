import { useMutation, useQuery } from 'convex/react';
import { useEffect, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { resolvePublicCalendarUrl } from '../../convex/geo/calendarAndPhotosLogic';
import { formatGpsPair, openStreetMapUrl } from '../../convex/geo/locationHistoryLogic';
import type { HubDetail, Resident } from './MapCanvas';
import { resolveSocialUrl } from './social';
import { formatCh } from './types';

const NETWORKS = ['AITown', 'iCal', 'X', 'Instagram', 'Facebook', 'TikTok', 'LinkedIn', 'YouTube', 'Threads', 'Bluesky'];

/**
 * Per-resident admin drawer inside Map view.
 * Connects the character's dedicated real eSIM and real Gmail vault records
 * (isolated from public viewers) and manages optional public profile links.
 */
export default function AdminPanel({
  resident,
  hub,
  onClose,
}: {
  resident: Resident;
  hub: HubDetail;
  onClose: () => void;
}) {
  const [token, setToken] = useState(() => localStorage.getItem('aitown_admin_token') ?? '');
  const [tokenDraft, setTokenDraft] = useState(token);
  const check = useQuery(api.geo.admin.checkToken, token ? { token } : 'skip');
  const unlocked = check?.ok === true;

  const vault = useQuery(
    api.geo.admin.getCharacterConnection,
    unlocked ? { token, hubSlug: hub.slug, idx: resident.idx, includeSecrets: false } : 'skip',
  );
  const saveProfile = useMutation(api.geo.admin.updateProfile);
  const connectEsim = useMutation(api.geo.admin.connectEsim);
  const connectGmail = useMutation(api.geo.admin.connectGmail);

  const ch = resident.channelNumber ?? (hub.order ?? 0) * 108 + resident.idx + 1;

  const [quickEsim, setQuickEsim] = useState({ carrier: '', phoneNumber: '', lpaUri: '' });
  const [quickGmail, setQuickGmail] = useState({
    email: '',
    password: '',
    appPassword: '',
    totpSecret: '',
    proxyEndpoint: '',
  });
  const [vaultStatus, setVaultStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [vaultBusy, setVaultBusy] = useState(false);

  const [form, setForm] = useState({
    contactEmail: resident.contactEmail ?? '',
    phone: resident.phone ?? '',
    googleEmail: resident.googleEmail ?? '',
    googleAttached: resident.googleAttached ?? false,
    googleCalendarId: resident.googleCalendarId ?? '',
    website: resident.website ?? '',
    adminNotes: resident.adminNotes ?? '',
  });
  const [socials, setSocials] = useState<{ network: string; handle: string; url: string }[]>(
    (resident.socials ?? []).map((s) => ({ network: s.network, handle: s.handle, url: s.url ?? '' })),
  );
  const [personaMd, setPersonaMd] = useState(resident.persona?.protocolMarkdown ?? '');
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setForm({
      contactEmail: resident.contactEmail ?? '',
      phone: resident.phone ?? '',
      googleEmail: resident.googleEmail ?? '',
      googleAttached: resident.googleAttached ?? false,
      googleCalendarId: resident.googleCalendarId ?? '',
      website: resident.website ?? '',
      adminNotes: resident.adminNotes ?? '',
    });
    setSocials(
      (resident.socials ?? []).map((s) => ({ network: s.network, handle: s.handle, url: s.url ?? '' })),
    );
    setPersonaMd(resident.persona?.protocolMarkdown ?? '');
    setVaultStatus(null);
  }, [resident.idx]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const chData = vault?.character;
    if (!chData || chData.idx !== resident.idx) return;
    setForm({
      contactEmail: chData.contactEmail ?? '',
      phone: chData.phone ?? '',
      googleEmail: chData.googleEmail ?? '',
      googleAttached: Boolean(chData.googleAttached),
      googleCalendarId: chData.googleCalendarId ?? '',
      website: chData.website ?? '',
      adminNotes: chData.adminNotes ?? '',
    });
  }, [vault?.character, resident.idx]);

  async function submitQuickVault(kind: 'esim' | 'gmail') {
    setVaultBusy(true);
    setVaultStatus(null);
    try {
      if (kind === 'esim') {
        await connectEsim({
          token,
          hubSlug: hub.slug,
          idx: resident.idx,
          carrier: quickEsim.carrier,
          phoneNumber: quickEsim.phoneNumber,
          lpaUri: quickEsim.lpaUri || undefined,
        });
        setQuickEsim({ carrier: '', phoneNumber: '', lpaUri: '' });
        setVaultStatus({ kind: 'ok', text: 'Connected real eSIM in vault.' });
      } else {
        await connectGmail({
          token,
          hubSlug: hub.slug,
          idx: resident.idx,
          email: quickGmail.email,
          password: quickGmail.password || undefined,
          appPassword: quickGmail.appPassword || undefined,
          totpSecret: quickGmail.totpSecret || undefined,
          proxyEndpoint: quickGmail.proxyEndpoint || undefined,
        });
        setQuickGmail({
          email: '',
          password: '',
          appPassword: '',
          totpSecret: '',
          proxyEndpoint: '',
        });
        setVaultStatus({ kind: 'ok', text: 'Connected real Gmail in vault.' });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setVaultStatus({ kind: 'err', text: msg.replace(/^\[CONVEX [^\]]+\]\s*/i, '').slice(0, 220) });
    } finally {
      setVaultBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    try {
      await saveProfile({
        token,
        hubSlug: hub.slug,
        idx: resident.idx,
        patch: {
          ...form,
          socials: socials
            .filter((s) => s.network.trim() && s.handle.trim())
            .map((s) => ({ network: s.network, handle: s.handle, url: s.url || undefined })),
          persona: resident.persona
            ? { ...resident.persona, protocolMarkdown: personaMd.trim() }
            : undefined,
        },
      });
      setStatus({ kind: 'ok', text: `Saved ${resident.name}'s profile.` });
    } catch (err) {
      setStatus({ kind: 'err', text: String(err instanceof Error ? err.message : err).slice(0, 240) });
    } finally {
      setBusy(false);
    }
  }

  if (!unlocked) {
    return (
      <div>
        <div className="geo-kicker">admin · {resident.name}</div>
        <h2 className="geo-h2 serif" style={{ marginTop: 6 }}>
          Admin access
        </h2>
        <p className="geo-blurb">
          Each resident has a private identity vault for connecting a real eSIM and Gmail account, plus optional public
          profile links. Editing is gated by this deployment&apos;s admin token.
        </p>
        <div className="geo-ask" style={{ marginTop: 12 }}>
          <input
            type="password"
            value={tokenDraft}
            onChange={(e) => setTokenDraft(e.target.value)}
            placeholder="admin token"
            autoComplete="off"
          />
          <button
            type="button"
            onClick={() => {
              localStorage.setItem('aitown_admin_token', tokenDraft.trim());
              setToken(tokenDraft.trim());
            }}
            disabled={!tokenDraft.trim()}
          >
            Unlock
          </button>
        </div>
        {check && check.ok === false ? (
          <div className="geo-hint" style={{ color: '#f08c7a' }}>
            {check.reason}
          </div>
        ) : null}
        <div className="geo-hint">
          The token is set on the backend with <span className="mono">npx convex env set ADMIN_TOKEN …</span> - it never
          ships in the frontend bundle.
        </div>
        <button className="geo-btn" style={{ marginTop: 12 }} onClick={onClose}>
          ← back
        </button>
      </div>
    );
  }

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
        <div className="geo-kicker">
          admin · {formatCh(ch)} · {resident.name}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <a
            href={`/admin?ch=${ch}`}
            className="geo-btn active"
            style={{ textDecoration: 'none' }}
          >
            Full Vault
          </a>
          <button type="button" className="geo-btn" onClick={onClose}>
            ← back
          </button>
        </div>
      </div>

      {/* Private eSIM + Gmail Vault Section */}
      <div className="geo-section-title">private esim &amp; gmail vault</div>
      <div
        style={{
          border: '1px solid var(--line)',
          borderRadius: 10,
          padding: 10,
          background: 'var(--panel-2)',
          fontSize: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <b>Real eSIM</b>
            <span className="mono" style={{ color: vault?.esim ? 'var(--accent)' : 'var(--muted)' }}>
              {vault?.esim ? `${vault.esim.carrier} · ${vault.esim.maskedPhone}` : 'not connected'}
            </span>
          </div>
          {!vault?.esim ? (
            <div className="geo-form" style={{ marginTop: 6 }}>
              <input
                value={quickEsim.carrier}
                onChange={(e) => setQuickEsim({ ...quickEsim, carrier: e.target.value })}
                placeholder="Carrier (e.g. US Mobile)"
              />
              <input
                value={quickEsim.phoneNumber}
                onChange={(e) => setQuickEsim({ ...quickEsim, phoneNumber: e.target.value })}
                placeholder="+17045550244"
              />
              <input
                value={quickEsim.lpaUri}
                onChange={(e) => setQuickEsim({ ...quickEsim, lpaUri: e.target.value })}
                placeholder="LPA:1$smdp$matchingId (optional)"
              />
              <button
                type="button"
                className="geo-btn active"
                disabled={vaultBusy || !quickEsim.carrier.trim() || !quickEsim.phoneNumber.trim()}
                onClick={() => submitQuickVault('esim')}
              >
                Connect eSIM
              </button>
            </div>
          ) : null}
        </div>

        <div style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <b>Real Gmail</b>
            <span className="mono" style={{ color: vault?.gmail ? 'var(--accent)' : 'var(--muted)' }}>
              {vault?.gmail ? vault.gmail.email : 'not connected'}
            </span>
          </div>
          {!vault?.gmail ? (
            <div className="geo-form" style={{ marginTop: 6 }}>
              <input
                type="email"
                value={quickGmail.email}
                onChange={(e) => setQuickGmail({ ...quickGmail, email: e.target.value })}
                placeholder="character@gmail.com"
              />
              <input
                type="password"
                value={quickGmail.password}
                onChange={(e) => setQuickGmail({ ...quickGmail, password: e.target.value })}
                placeholder="Password (optional)"
                autoComplete="off"
              />
              <input
                type="password"
                value={quickGmail.appPassword}
                onChange={(e) => setQuickGmail({ ...quickGmail, appPassword: e.target.value })}
                placeholder="16-char App Password (optional)"
                autoComplete="off"
              />
              <input
                value={quickGmail.totpSecret}
                onChange={(e) => setQuickGmail({ ...quickGmail, totpSecret: e.target.value })}
                placeholder="Base32 TOTP secret (optional)"
                autoComplete="off"
              />
              <input
                value={quickGmail.proxyEndpoint}
                onChange={(e) => setQuickGmail({ ...quickGmail, proxyEndpoint: e.target.value })}
                placeholder="socks5://198.51.100.10:1080 (optional)"
                autoComplete="off"
              />
              <button
                type="button"
                className="geo-btn active"
                disabled={vaultBusy || !quickGmail.email.trim()}
                onClick={() => submitQuickVault('gmail')}
              >
                Connect Gmail
              </button>
            </div>
          ) : null}
        </div>

        <div style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <b>Dedicated Android Phone</b>
            <span
              className="mono"
              style={{
                color: vault?.device
                  ? vault.device.lockComplianceStatus === 'verified_locked'
                    ? 'var(--accent)'
                    : String(vault.device.lockComplianceStatus).startsWith('blocked_')
                      ? '#f08c7a'
                      : 'var(--warm)'
                  : 'var(--muted)',
              }}
            >
              {vault?.device
                ? `${vault.device.deviceId} · ${vault.device.marketingName} · ${vault.device.lockComplianceStatus}`
                : resident.handsetModel
                  ? `${resident.handsetModel} · pending sync`
                  : 'not provisioned'}
            </span>
          </div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
              marginTop: 6,
            }}
          >
            <span style={{ color: 'var(--muted)', fontSize: 11 }}>Schedule Calendar (.ics)</span>
            <a
              href={resolvePublicCalendarUrl(ch, form.googleCalendarId || resident.googleCalendarId)}
              target="_blank"
              rel="noreferrer"
              className="mono"
              style={{ color: 'var(--accent)', fontSize: 11, textDecoration: 'underline' }}
            >
              ch{String(ch).padStart(4, '0')}.ics ↗
            </a>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <b>Google Location History</b>
            <a
              href={openStreetMapUrl(
                resident.lastGpsLat ?? resident.homeLat,
                resident.lastGpsLng ?? resident.homeLng,
              )}
              target="_blank"
              rel="noreferrer"
              className="mono"
              style={{ color: 'var(--accent)', textDecoration: 'underline' }}
            >
              GPS {formatGpsPair(resident.lastGpsLat ?? resident.homeLat, resident.lastGpsLng ?? resident.homeLng, 5)} ↗
            </a>
          </div>
          <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 2 }}>
            {resident.lastGpsPlace ?? resident.homeName} · Open Full Vault for 7-day Timeline &amp; GPX
          </div>
        </div>

        {vaultStatus ? (
          <div className="geo-hint" style={{ margin: 0, color: vaultStatus.kind === 'ok' ? 'var(--accent)' : '#f08c7a' }}>
            {vaultStatus.text}
          </div>
        ) : null}
      </div>

      {/* Existing Public Profile Links Form */}
      <form onSubmit={submit}>
        <div className="geo-section-title">public profile links (visible to viewers)</div>
        <div className="geo-form">
          <label>
            Public contact email
            <input
              value={form.contactEmail}
              onChange={(e) => setForm({ ...form, contactEmail: e.target.value })}
              placeholder="them@example.com"
              type="email"
            />
          </label>
          <label>
            Public phone (leave blank to keep private)
            <input
              value={form.phone}
              onChange={(e) => setForm({ ...form, phone: e.target.value })}
              placeholder="+1 …"
              inputMode="tel"
            />
          </label>
          <label>
            Public Google email (leave blank to keep private)
            <input
              value={form.googleEmail}
              onChange={(e) => setForm({ ...form, googleEmail: e.target.value })}
              placeholder="them@gmail.com"
              type="email"
            />
          </label>
          <label>
            Google Calendar ID
            <input
              value={form.googleCalendarId}
              onChange={(e) => setForm({ ...form, googleCalendarId: e.target.value })}
              placeholder="…@group.calendar.google.com"
            />
          </label>
          <label>
            Website
            <input
              value={form.website}
              onChange={(e) => setForm({ ...form, website: e.target.value })}
              placeholder="https://…"
            />
          </label>
        </div>

        <div className="geo-section-title">social channels</div>
        {socials.map((s, i) => (
          <div className="geo-social-row" key={i}>
            <select
              value={s.network}
              onChange={(e) => {
                const next = [...socials];
                next[i] = { ...s, network: e.target.value };
                setSocials(next);
              }}
            >
              {NETWORKS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <input
              value={s.handle}
              onChange={(e) => {
                const next = [...socials];
                next[i] = { ...s, handle: e.target.value };
                setSocials(next);
              }}
              placeholder="@handle"
            />
            <input
              value={s.url}
              onChange={(e) => {
                const next = [...socials];
                next[i] = { ...s, url: e.target.value };
                setSocials(next);
              }}
              placeholder="profile URL (optional)"
            />
            {resolveSocialUrl(s.network, s.handle, s.url) ? (
              <a
                href={resolveSocialUrl(s.network, s.handle, s.url) ?? '#'}
                target="_blank"
                rel="noreferrer"
                className="geo-hint"
                title="Saved link"
              >
                ↗
              </a>
            ) : null}
            <button
              type="button"
              className="geo-btn"
              onClick={() => setSocials(socials.filter((_, j) => j !== i))}
              aria-label="remove"
            >
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="geo-btn"
          style={{ marginTop: 6 }}
          onClick={() => setSocials([...socials, { network: 'X', handle: '', url: '' }])}
        >
          + add channel
        </button>

        <div className="geo-section-title">persona</div>
        {resident.persona ? (
          <>
            <div className="geo-hint">
              Generated {new Date(resident.persona.generatedAt).toLocaleString()} by {resident.persona.generatedBy} ·{' '}
              {resident.persona.characterfile.bio.length} bio lines · {resident.persona.characterfile.secrets.length}{' '}
              secrets
            </div>
            <div className="geo-hint mono" style={{ fontSize: 11 }}>
              Big Five: O {resident.persona.bigFive.openness.toFixed(2)} · C{' '}
              {resident.persona.bigFive.conscientiousness.toFixed(2)} · E{' '}
              {resident.persona.bigFive.extraversion.toFixed(2)} · A{' '}
              {resident.persona.bigFive.agreeableness.toFixed(2)} · N{' '}
              {resident.persona.bigFive.neuroticism.toFixed(2)}
            </div>
            <textarea
              className="geo-textarea mono"
              value={personaMd}
              onChange={(e) => setPersonaMd(e.target.value)}
              placeholder="protocol-first Markdown persona"
              rows={10}
            />
          </>
        ) : (
          <div className="geo-hint">No persona generated yet - it is built during seeding.</div>
        )}

        <div className="geo-section-title">operator notes</div>
        <textarea
          className="geo-textarea"
          value={form.adminNotes}
          onChange={(e) => setForm({ ...form, adminNotes: e.target.value })}
          placeholder="Public/profile notes..."
          rows={3}
        />

        <button className="geo-btn" type="submit" disabled={busy} style={{ marginTop: 12, width: '100%' }}>
          {busy ? 'Saving…' : 'Save public profile'}
        </button>
        {status ? (
          <div className="geo-hint" style={{ color: status.kind === 'ok' ? 'var(--accent)' : '#f08c7a' }}>
            {status.text}
          </div>
        ) : null}
        <div className="geo-hint">
          {vault?.character?.profileUpdatedAt ?? resident.profileUpdatedAt
            ? `Last updated ${new Date((vault?.character?.profileUpdatedAt ?? resident.profileUpdatedAt)!).toLocaleString()}`
            : 'No public profile edits yet.'}
        </div>
      </form>
    </div>
  );
}
