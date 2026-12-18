import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, uploadFile } from '../api';
import { contactsFromInput, parseVCard } from '../vcard';

const PHASE_META = {
  disconnected: {
    label: 'Not connected',
    dot: 'bg-slate-400',
    chip: 'bg-slate-100 text-slate-600',
  },
  connecting: {
    label: 'Connecting',
    dot: 'bg-amber-500',
    chip: 'bg-amber-100 text-amber-700',
  },
  qr: {
    label: 'Scan QR',
    dot: 'bg-sky-500',
    chip: 'bg-sky-100 text-sky-700',
  },
  open: {
    label: 'Connected',
    dot: 'bg-emerald-500',
    chip: 'bg-emerald-100 text-emerald-700',
  },
  logged_out: {
    label: 'Logged out',
    dot: 'bg-red-500',
    chip: 'bg-red-100 text-red-700',
  },
};

function statusText(status) {
  if (!status) return 'Checking WhatsApp connection…';
  if (status.phase === 'open') {
    const name = status.me?.name || 'WhatsApp';
    const phone = status.me?.phone ? ` · +${status.me.phone}` : '';
    return `${name}${phone}`;
  }
  if (status.phase === 'qr') {
    return 'Open WhatsApp on your phone → Settings → Linked devices → Link a device.';
  }
  if (status.phase === 'connecting') return 'Starting the WhatsApp session…';
  if (status.phase === 'logged_out') {
    return status.last_error || 'Logged out. Connect again to scan a new QR.';
  }
  if (status.has_session) return 'A saved session was found. Click Connect to come online.';
  return 'No WhatsApp session yet. Click Connect to get a QR code.';
}

function ResultBadge({ status }) {
  const tones = {
    sent: 'bg-emerald-100 text-emerald-700',
    failed: 'bg-red-100 text-red-700',
    invalid: 'bg-amber-100 text-amber-700',
    pending: 'bg-slate-100 text-slate-500',
  };
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
        tones[status] || tones.pending
      }`}
    >
      {status}
    </span>
  );
}

// Export the current send log as a CSV file. Everything comes from the job
// already in memory - no extra server call and nothing written to the database.
function downloadJobLog(job, accountName) {
  if (!job) return;
  const cell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const started = job.started_at ? new Date(job.started_at * 1000).toLocaleString() : '';
  const rows = [
    ['Date', 'Account', 'Number', 'Name', 'Status', 'Detail', 'Message ID', 'Message'],
    ...(job.results || []).map((item) => [
      started,
      accountName || job.connection_name || '',
      item.number || '',
      item.name || '',
      item.status || '',
      item.error || '',
      item.message_id || '',
      job.message_preview || '',
    ]),
  ];
  // BOM makes Excel read Urdu/UTF-8 text correctly.
  const csv = `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`;
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  link.download = `wa-send-log-${job.id}-${stamp}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// One named WhatsApp account. It owns its QR card and its own bulk message
// window; conversations still land in the shared Inbox with its name on them.
function AccountCard({ account, limits, jobs, onChanged, onRemoved }) {
  const id = account.id;
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [busyName, setBusyName] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(account.name);

  const [numbers, setNumbers] = useState('');
  const [message, setMessage] = useState('');
  const [image, setImage] = useState(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [countryCode, setCountryCode] = useState('');
  const [delaySeconds, setDelaySeconds] = useState(7);
  const [starting, setStarting] = useState(false);

  const [jobId, setJobId] = useState(null);
  const [job, setJob] = useState(null);
  const jobIdRef = useRef(null);
  const fileInputRef = useRef(null);
  const imageInputRef = useRef(null);
  const messageRef = useRef(null);

  useEffect(() => {
    setNameDraft(account.name);
  }, [account.name]);

  useEffect(() => {
    jobIdRef.current = jobId;
  }, [jobId]);

  // After a reload, re-attach to a job that is still running for this account.
  useEffect(() => {
    if (jobIdRef.current) return;
    const running = (jobs || []).find(
      (entry) =>
        entry.connection_id === id &&
        (entry.status === 'running' || entry.status === 'cancelling')
    );
    if (running) setJobId(running.id);
  }, [jobs, id]);

  // Follow a send job until it ends (even after a page reload).
  useEffect(() => {
    if (!jobId) return undefined;
    let alive = true;
    let timer = null;

    async function tick() {
      try {
        const { job: data } = await api.waQrJob(jobId);
        if (!alive) return;
        setJob(data);
        if (data.status === 'running' || data.status === 'cancelling') {
          timer = setTimeout(tick, 1500);
        }
      } catch (e) {
        if (!alive) return;
        if (e.status === 404) {
          setJob(null);
          setJobId(null);
          return;
        }
        setErr(e.message || 'Could not read send progress');
        timer = setTimeout(tick, 3000);
      }
    }

    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [jobId]);

  async function connect() {
    setBusy('connect');
    setErr('');
    setNotice('');
    try {
      await api.waQrConnect(id);
      await onChanged();
    } catch (e) {
      setErr(e.message || 'Could not start WhatsApp');
    } finally {
      setBusy('');
    }
  }

  async function logout() {
    if (
      !window.confirm(
        `Logout "${account.name}"? You will have to scan the QR again to send messages.`
      )
    ) {
      return;
    }
    setBusy('logout');
    setErr('');
    setNotice('');
    try {
      await api.waQrLogout(id);
      setJob(null);
      setJobId(null);
      await onChanged();
    } catch (e) {
      setErr(e.message || 'Could not logout');
    } finally {
      setBusy('');
    }
  }

  async function remove() {
    if (
      !window.confirm(
        `Remove the "${account.name}" account? Its saved session will be deleted. Inbox chats stay, but lose the name tag.`
      )
    ) {
      return;
    }
    setBusy('remove');
    try {
      await api.waQrDeleteAccount(id);
      await onRemoved();
    } catch (e) {
      setErr(e.message || 'Could not remove the account');
      setBusy('');
    }
  }

  async function saveName() {
    const clean = nameDraft.trim();
    if (!clean) {
      setErr('Account name cannot be empty.');
      return;
    }
    setBusyName(true);
    try {
      await api.waQrRenameAccount(id, clean);
      setEditingName(false);
      await onChanged();
    } catch (e) {
      setErr(e.message || 'Could not rename the account');
    } finally {
      setBusyName(false);
    }
  }

  async function startSend(e) {
    e.preventDefault();
    if (!account.connected) {
      setErr(`Connect "${account.name}" first (scan its QR).`);
      return;
    }
    setStarting(true);
    setErr('');
    setNotice('');
    try {
      // If a whole vCard file was pasted into the box, turn it into plain
      // number lines before sending.
      const resolved = contactsFromInput(numbers);
      if (resolved.imported && resolved.text !== numbers) setNumbers(resolved.text);

      const { job: created } = await api.waQrBulk({
        connection_id: id,
        numbers: resolved.text,
        message,
        default_country_code: countryCode.replace(/\D/g, ''),
        delay_seconds: Number(delaySeconds) || limits?.default_delay_seconds || 7,
        media_url: image?.url,
        media_type: image ? 'image' : undefined,
      });
      setJob(created);
      setJobId(created.id);
      setNotice(`Bulk send started for ${created.total} contact${created.total === 1 ? '' : 's'}.`);
      await onChanged();
    } catch (e) {
      setErr(e.message || 'Could not start the bulk send');
    } finally {
      setStarting(false);
    }
  }

  async function cancelSend() {
    if (!jobId) return;
    setErr('');
    try {
      const { job: next } = await api.waQrCancel(jobId);
      setJob((current) => (current ? { ...current, ...next } : current));
    } catch (e) {
      setErr(e.message || 'Could not cancel');
    }
  }

  const contactCount = useMemo(
    () =>
      contactsFromInput(numbers)
        .text.split(/[\n,;]+/)
        .map((value) => value.trim())
        .filter(Boolean).length,
    [numbers]
  );

  const phase = account.phase || 'disconnected';
  const meta = PHASE_META[phase] || PHASE_META.disconnected;
  const jobRunning = job && (job.status === 'running' || job.status === 'cancelling');
  const messageLimit = image
    ? limits?.max_caption_chars || 1024
    : limits?.max_message_chars || 4096;
  const overLimit = message.length > messageLimit;
  const jobResults = job?.results || [];
  const done = job ? job.sent + job.failed : 0;
  const progress = job && job.total ? Math.round((done / job.total) * 100) : 0;
  const failedNumbers = jobResults.filter(
    (item) => item.status === 'failed' && /^\d+$/.test(item.number)
  );

  async function copyFailed() {
    if (!failedNumbers.length) return;
    try {
      await navigator.clipboard.writeText(failedNumbers.map((item) => item.number).join('\n'));
      setNotice('Failed numbers copied.');
    } catch {
      setErr('Could not copy to the clipboard.');
    }
  }

  function reuseFailed() {
    if (!failedNumbers.length) return;
    setNumbers(failedNumbers.map((item) => item.number).join('\n'));
    setNotice('Failed numbers loaded into the contact box.');
  }

  function insertNameToken() {
    const token = '{name}';
    const limit = image
      ? limits?.max_caption_chars || 1024
      : limits?.max_message_chars || 4096;
    if (message.length + token.length > limit) {
      setErr(`Message limit ${limit} characters hai.`);
      return;
    }
    const el = messageRef.current;
    if (!el) {
      setMessage((current) => `${current}${token}`);
      return;
    }
    const start = el.selectionStart ?? message.length;
    const end = el.selectionEnd ?? start;
    setMessage(`${message.slice(0, start)}${token}${message.slice(end)}`);
    requestAnimationFrame(() => {
      el.focus();
      const caret = start + token.length;
      el.setSelectionRange(caret, caret);
    });
  }

  async function handleImageFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow picking the same file again
    if (!file) return;

    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.type)) {
      setErr('JPG, PNG ya WEBP image select karein.');
      return;
    }
    if (file.size > 16 * 1024 * 1024) {
      setErr('Image 16 MB se choti honi chahiye.');
      return;
    }

    setImageBusy(true);
    setErr('');
    setNotice('');
    try {
      const saved = await uploadFile(file);
      setImage({ url: saved.url, name: file.name, size: file.size });
    } catch (uploadError) {
      setErr(uploadError.message || 'Image upload nahi ho saki.');
    } finally {
      setImageBusy(false);
    }
  }

  function removeImage() {
    setImage(null);
  }

  async function handleVcfFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow picking the same file again
    if (!file) return;

    if (file.size > 8 * 1024 * 1024) {
      setErr('vCard file bohot badi hai (max 8 MB).');
      return;
    }

    let parsed;
    try {
      parsed = parseVCard(await file.text());
    } catch {
      setErr('vCard file read nahi ho saki.');
      return;
    }

    if (!parsed.has_cards) {
      setErr('Is file me koi vCard contact nahi mila (.vcf file select karein).');
      return;
    }
    if (!parsed.contacts.length) {
      setErr('Contacts mile, lekin kisi me phone number nahi tha.');
      return;
    }

    // Merge with whatever is already in the box and skip duplicates by number.
    const existing = numbers
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const keyOf = (line) => line.replace(/\D/g, '').replace(/^00/, '');
    const seen = new Set(existing.map(keyOf));
    const added = [];
    for (const contact of parsed.contacts) {
      const key = keyOf(contact.line);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      added.push(contact.line);
    }

    setNumbers([...existing, ...added].join('\n'));
    setErr('');
    const extras = [];
    if (parsed.without_number) extras.push(`${parsed.without_number} bina number`);
    setNotice(
      `${added.length} number ${file.name} se import hue${extras.length ? ` (${extras.join(', ')})` : ''}. ${
        parsed.contacts.length - added.length
      } duplicate skip.`
    );
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`h-2.5 w-2.5 rounded-full ${meta.dot}`} aria-hidden="true" />
            {editingName ? (
              <span className="flex items-center gap-2">
                <input
                  aria-label="Account name"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  maxLength={80}
                  className="w-56 rounded-lg border border-slate-300 px-2 py-1 text-sm outline-none focus:border-brand"
                />
                <button
                  type="button"
                  onClick={saveName}
                  disabled={busyName || !nameDraft.trim()}
                  className="rounded-lg bg-brand px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-50"
                >
                  {busyName ? 'Saving…' : 'Save'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setNameDraft(account.name);
                    setEditingName(false);
                  }}
                  className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-600"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <p className="text-sm font-bold text-slate-800">{account.name}</p>
            )}
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${meta.chip}`}
            >
              {meta.label}
            </span>
            <span className="text-[10px] text-slate-400">#{account.id}</span>
          </div>
          <p className="mt-1 max-w-xl text-xs text-slate-500">{statusText(account)}</p>
          {phase === 'open' ? (
            <p className="mt-1 max-w-xl text-xs text-emerald-600">
              Is account ki chats Inbox me “WhatsApp QR” channel ke neeche show hoti hain — har chat
              par yehi naam dikhega, aur wahin se reply bhi kar sakte hain.
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!editingName ? (
            <button
              type="button"
              onClick={() => setEditingName(true)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-50"
            >
              Rename
            </button>
          ) : null}
          {phase === 'open' ? (
            <button
              type="button"
              onClick={logout}
              disabled={busy === 'logout'}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
            >
              {busy === 'logout' ? 'Logging out…' : 'Logout'}
            </button>
          ) : (
            <button
              type="button"
              onClick={connect}
              disabled={busy === 'connect' || phase === 'connecting'}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-brand/90 disabled:opacity-50"
            >
              {busy === 'connect' || phase === 'connecting' ? 'Connecting…' : 'Connect'}
            </button>
          )}
          <button
            type="button"
            onClick={remove}
            disabled={busy === 'remove'}
            title="Remove this account"
            className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-sm font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-50"
          >
            {busy === 'remove' ? 'Removing…' : 'Remove'}
          </button>
        </div>
      </div>

      {phase === 'qr' ? (
        <div className="mt-4 flex flex-col items-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4">
          {account.qr_data_url ? (
            <img
              src={account.qr_data_url}
              alt={`WhatsApp QR code for ${account.name}`}
              className="h-64 w-64 rounded-lg bg-white p-2 shadow-sm"
            />
          ) : (
            <div className="flex h-64 w-64 items-center justify-center rounded-lg bg-white text-sm text-slate-400">
              Generating QR…
            </div>
          )}
          <p className="text-center text-xs text-slate-500">
            QR refresh automatic hota hai. Phone par WhatsApp → Linked devices → Link a device se
            scan karein.
          </p>
        </div>
      ) : null}

      {err ? (
        <div className="mt-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {err}
        </div>
      ) : null}
      {notice ? (
        <div className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
          {notice}
        </div>
      ) : null}

      <div className="mt-5 border-t border-slate-100 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-slate-800">Bulk message</h2>
          <p className="text-xs text-slate-400">
            Max {limits?.max_contacts || 500} contacts · min {limits?.min_delay_seconds || 3}s delay
          </p>
        </div>

        <form onSubmit={startSend} className="mt-3 space-y-3">
          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-600">
                Contacts (one per line, comma separated, or import a .vcf)
              </span>
              <span className="flex items-center gap-2">
                <span className="text-xs font-normal text-slate-400">{contactCount} entries</span>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={jobRunning}
                  className="rounded-lg border border-brand bg-white px-2.5 py-1 text-xs font-semibold text-brand transition hover:bg-brand-soft disabled:opacity-50"
                >
                  Import .vcf
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".vcf,.vcard,text/vcard,text/x-vcard,text/plain"
                  className="hidden"
                  onChange={handleVcfFile}
                />
              </span>
            </div>
            <textarea
              aria-label="Contacts"
              value={numbers}
              onChange={(e) => setNumbers(e.target.value)}
              rows={6}
              placeholder={'923001234567\n923451234567\nName 03001234567\n\n…ya .vcf file import karein'}
              disabled={jobRunning}
              className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm outline-none transition focus:border-lemon disabled:bg-slate-50"
            />
            <span className="mt-1 block text-[10px] text-slate-400">
              Full number with country code best hai (e.g. +92 300 1234567). Local 0300… numbers ke
              liye country code neeche dein. Duplicates automatically remove hote hain. Phone /
              Google Contacts se export ki hui .vcf file bhi import ho sakti hai.
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-slate-600">
                Default country code
              </span>
              <input
                value={countryCode}
                onChange={(e) => setCountryCode(e.target.value.replace(/[^\d]/g, '').slice(0, 4))}
                placeholder="e.g. 92"
                inputMode="numeric"
                disabled={jobRunning}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-lemon disabled:bg-slate-50"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-slate-600">
                Delay between messages (seconds)
              </span>
              <input
                type="number"
                min={limits?.min_delay_seconds || 3}
                max={limits?.max_delay_seconds || 60}
                value={delaySeconds}
                onChange={(e) => setDelaySeconds(e.target.value)}
                disabled={jobRunning}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-lemon disabled:bg-slate-50"
              />
            </label>
          </div>

          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-600">
                {image ? 'Caption' : 'Message'}
              </span>
              <span className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={insertNameToken}
                  disabled={jobRunning}
                  title="Har contact ke sath uska saved naam lag jayega"
                  className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
                >
                  + {'{name}'}
                </button>
                <span
                  className={`text-xs font-normal ${
                    overLimit ? 'font-semibold text-red-600' : 'text-slate-400'
                  }`}
                >
                  {message.length}/{messageLimit}
                </span>
              </span>
            </div>
            <textarea
              ref={messageRef}
              aria-label="Message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={5}
              maxLength={messageLimit}
              placeholder={'Assalam o Alaikum {name}, …'}
              disabled={jobRunning}
              className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-lemon disabled:bg-slate-50"
            />
            <span className="mt-1 block text-[10px] text-slate-400">
              {'{name}'} likhein to har contact ke sath uska saved naam automatically aa jayega (jaise
              .vcf se import hua naam). Naam na ho to token khali reh jata hai.
            </span>

            <div className="mt-2 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-slate-300 bg-slate-50/70 p-2.5">
              {image ? (
                <img
                  src={image.url}
                  alt="Attachment preview"
                  className="h-16 w-16 rounded-md border border-slate-200 object-cover"
                />
              ) : (
                <div className="flex h-16 w-16 items-center justify-center rounded-md border border-slate-200 bg-white text-[10px] font-semibold uppercase tracking-wide text-slate-300">
                  Image
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-slate-700">
                  {image ? image.name : 'Image attach karein (optional)'}
                </p>
                <p className="text-[10px] text-slate-400">
                  {image
                    ? `Har contact ko yahi image jayegi. Caption me {name} chalta hai (max ${
                        limits?.max_caption_chars || 1024
                      } characters).`
                    : 'JPG / PNG / WEBP, max 16 MB. Image ke sath caption 1024 characters tak.'}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {image ? (
                  <button
                    type="button"
                    onClick={removeImage}
                    disabled={jobRunning}
                    className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-600 transition hover:bg-slate-100 disabled:opacity-50"
                  >
                    Remove
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  disabled={jobRunning || imageBusy}
                  className="rounded-lg border border-brand bg-white px-2.5 py-1 text-xs font-semibold text-brand transition hover:bg-brand-soft disabled:opacity-50"
                >
                  {imageBusy ? 'Uploading…' : image ? 'Change image' : 'Attach image'}
                </button>
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  onChange={handleImageFile}
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-slate-400">
              {account.connected
                ? 'Ready to send.'
                : 'Pehle is account ko connect karein — form filled rakha ja sakta hai.'}
            </p>
            <button
              type="submit"
              disabled={
                !account.connected ||
                jobRunning ||
                starting ||
                imageBusy ||
                overLimit ||
                (!message.trim() && !image) ||
                contactCount === 0
              }
              className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {starting ? 'Starting…' : jobRunning ? 'Sending…' : 'Start bulk send'}
            </button>
          </div>
        </form>
      </div>

      {job ? (
        <div className="mt-5 overflow-hidden rounded-xl border border-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-4 py-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-slate-800">Send progress</h2>
                {job.media_type === 'image' && job.media_url ? (
                  <img
                    src={job.media_url}
                    alt="Attached image"
                    className="h-7 w-7 rounded border border-slate-200 object-cover"
                  />
                ) : null}
              </div>
              <p className="mt-0.5 text-xs text-slate-500">
                {job.status === 'running'
                  ? 'Sending…'
                  : job.status === 'cancelling'
                    ? 'Cancelling after the current message…'
                    : job.status === 'cancelled'
                      ? 'Cancelled'
                      : job.status === 'failed'
                        ? 'Stopped with an error'
                        : 'Finished'}
                {job.message_preview ? ` · “${job.message_preview}”` : ''}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => downloadJobLog(job, account.name)}
                title="Save this send log as a CSV file"
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50"
              >
                ⬇ Download log
              </button>
              {jobRunning ? (
                <button
                  type="button"
                  onClick={cancelSend}
                  disabled={job.status === 'cancelling'}
                  className="rounded-lg border border-red-200 px-3 py-1.5 text-xs font-semibold text-red-600 transition hover:bg-red-50 disabled:opacity-50"
                >
                  {job.status === 'cancelling' ? 'Cancelling…' : 'Cancel send'}
                </button>
              ) : null}
            </div>
          </div>

          <div className="space-y-4 bg-white p-4">
            <div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full rounded-full transition-all ${
                    job.failed ? 'bg-amber-500' : 'bg-brand'
                  }`}
                  style={{ width: `${progress}%` }}
                />
              </div>
              <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-slate-500">
                <span>
                  {done} / {job.total} processed · {progress}%
                </span>
                <span>
                  <span className="font-semibold text-emerald-600">{job.sent} sent</span>
                  {' · '}
                  <span className="font-semibold text-red-600">{job.failed} failed</span>
                  {' · '}
                  <span className="font-semibold text-slate-600">{job.pending} pending</span>
                </span>
              </div>
            </div>

            {!jobRunning && failedNumbers.length ? (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={copyFailed}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50"
                >
                  Copy failed numbers
                </button>
                <button
                  type="button"
                  onClick={reuseFailed}
                  className="rounded-lg border border-brand px-3 py-1.5 text-xs font-semibold text-brand transition hover:bg-brand-soft"
                >
                  Load failed into form
                </button>
              </div>
            ) : null}

            <div className="max-h-80 overflow-y-auto rounded-lg border border-slate-100">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold">Number</th>
                    <th className="px-3 py-2 text-left font-semibold">Status</th>
                    <th className="px-3 py-2 text-left font-semibold">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {jobResults.map((item, index) => (
                    <tr key={`${item.number}-${index}`}>
                      <td className="px-3 py-2 align-top">
                        {item.name ? (
                          <div className="text-xs font-medium text-slate-700">{item.name}</div>
                        ) : null}
                        <div className="whitespace-nowrap font-mono text-xs text-slate-500">
                          {item.number}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <ResultBadge status={item.status} />
                      </td>
                      <td className="px-3 py-2 text-xs text-slate-500">
                        {item.error || (item.message_id ? `Sent · ${item.message_id}` : '—')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default function WhatsAppBulk() {
  const [data, setData] = useState(null);
  const [limits, setLimits] = useState(null);
  const [statusErr, setStatusErr] = useState('');
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    try {
      const response = await api.waQrStatus();
      setData(response);
      if (response.limits) setLimits(response.limits);
      setStatusErr('');
    } catch (e) {
      setStatusErr(e.message || 'Could not read WhatsApp status');
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function addAccount(e) {
    e.preventDefault();
    const name = newName.trim();
    if (!name) return;
    setAdding(true);
    setErr('');
    setNotice('');
    try {
      await api.waQrAddAccount(name);
      setNewName('');
      setNotice(`"${name}" add ho gaya. Ab Connect dabayein aur QR scan karein.`);
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not add the account');
    } finally {
      setAdding(false);
    }
  }

  const accounts = data?.accounts || [];
  const jobs = data?.jobs || [];
  const connectedCount = accounts.filter((account) => account.connected).length;

  return (
    <div className="h-full overflow-y-auto bg-sky-50 p-4 sm:p-6">
      <div className="mx-auto max-w-4xl space-y-5">
        <div>
          <h1 className="bg-gradient-to-br from-brand to-lemon bg-clip-text text-2xl font-bold text-transparent">
            Zeus9115 — WhatsApp QR &amp; Bulk Sender
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Ek se ziada WhatsApp numbers ek hi sath link karein. Har account ka apna QR aur apni
            message window hogi, aur saari chats Inbox me ek sath dikhengi. Owner-only.
          </p>
          {accounts.length ? (
            <p className="mt-1 text-xs text-emerald-600">
              {accounts.length} account{accounts.length === 1 ? '' : 's'} added · {connectedCount}{' '}
              connected
            </p>
          ) : null}
        </div>

        {statusErr ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {statusErr}
          </div>
        ) : null}
        {err ? (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {err}
          </div>
        ) : null}
        {notice ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
            {notice}
          </div>
        ) : null}

        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="text-sm font-bold text-slate-800">Add WhatsApp account</h2>
          <p className="mt-1 text-xs text-slate-500">
            Naam aap khat dete hain — yahi naam Inbox me us account ki chats par dikhega. Har account
            apne phone se alag QR scan karta hai.
          </p>
          <form onSubmit={addAccount} className="mt-3 flex flex-wrap items-center gap-2">
            <input
              aria-label="New account name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              maxLength={80}
              placeholder="e.g. Sales number, Acid pouch, Customer care"
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none transition focus:border-brand"
            />
            <button
              type="submit"
              disabled={adding || !newName.trim()}
              className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand/90 disabled:opacity-50"
            >
              {adding ? 'Adding…' : 'Add account'}
            </button>
          </form>
        </section>

        {accounts.length ? (
          accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              limits={limits}
              jobs={jobs}
              onChanged={refresh}
              onRemoved={refresh}
            />
          ))
        ) : (
          <section className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center">
            <p className="text-sm font-semibold text-slate-700">Abhi koi WhatsApp account nahi hai.</p>
            <p className="mt-1 text-xs text-slate-500">
              Upar naam likhkar “Add account” dabayein, phir us card par Connect se QR scan karein.
            </p>
          </section>
        )}

        <section className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-800">
          <p className="font-semibold">Important</p>
          <p className="mt-1">
            This uses your personal WhatsApp via WhatsApp Web. Bulk or unsolicited messages can get
            the number limited or banned. Only message contacts who agreed to receive your messages,
            keep a delay of at least 5–10 seconds, and avoid sending the exact same text to hundreds
            of unknown numbers. Har account ka session alag se database me save hota hai.
          </p>
        </section>
      </div>
    </div>
  );
}
