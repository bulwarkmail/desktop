// build.mjs puts src/pages/welcome-strings.json here: the page is a data: page, its script inline.
const STRINGS = __WELCOME_STRINGS__;
const RTL = ['ar', 'fa', 'he'];

/** The first of the system's languages the page has, by full tag, then by language. */
function pickLanguage(languages) {
  const codes = Object.keys(STRINGS);
  for (const raw of languages) {
    const tag = String(raw || '').toLowerCase();
    if (!tag) continue;
    const exact = codes.find((code) => code.toLowerCase() === tag);
    if (exact) return exact;
    if (/^zh-(?:tw|hk|mo|hant)/.test(tag)) return 'zh-TW';
    if (/^no(?:-|$)/.test(tag)) return 'nb';
    const base = codes.find((code) => code.toLowerCase() === tag.split('-')[0]);
    if (base) return base;
  }
  return 'en';
}

const language = pickLanguage([
  ...(Array.isArray(window.bulwarkWelcome?.options?.languages) ? window.bulwarkWelcome.options.languages : []),
  navigator.language,
  ...(navigator.languages || []),
]);
const text = STRINGS[language];
document.documentElement.lang = language;
document.documentElement.dir = RTL.includes(language) ? 'rtl' : 'ltr';

const byId = (id) => document.getElementById(id);
const fill = {
  'choice-title': 'choiceTitle', 'server-label': 'serverChoice', 'server-text': 'serverChoiceText', 'alone-label': 'aloneChoice', 'alone-text': 'aloneChoiceText',
  'server-title': 'serverChoice', 'server-lead': 'serverLead', 'url-label': 'urlLabel',
  'account-title': 'aloneChoice', 'account-lead': 'intro', 'email-label': 'emailLabel',
  'privacy-title': 'privacyTitle', 'privacy-intro': 'privacyIntro',
  'telemetry-label': 'telemetryLabel', 'telemetry-short': 'telemetryShort', 'telemetry-more': 'details', 'telemetry-text': 'telemetryText',
  'crash-label': 'crashLabel', 'crash-short': 'crashShort', 'crash-more': 'details', 'crash-text': 'crashText',
};
for (const [id, key] of Object.entries(fill)) byId(id).textContent = text[key];
for (const button of document.querySelectorAll('footer .primary')) button.textContent = text.continueLabel;
for (const button of document.querySelectorAll('footer .secondary')) button.textContent = text.back;
// The window's title stays "Bulwark" on every page: the headings name the pages.

const { allowStandalone, mode, instanceUrl, urlLocked, page, askTelemetry, askCrashReports } = window.bulwarkWelcome.options;

if (!askTelemetry) byId('telemetry-row').remove();
if (!askCrashReports) byId('crash-row').remove();
byId(allowStandalone && mode === 'standalone' ? 'choose-alone' : 'choose-server').checked = true;
if (instanceUrl) byId('url').value = instanceUrl;
if (urlLocked) byId('url').readOnly = true;
// Nothing to choose, so the first page has nothing before it.
if (!allowStandalone) byId('server-back').remove();

/** What the choice leads to. A server the organisation set has no page: there is nothing to type. */
function pages() {
  const alone = byId('choose-alone').checked;
  return [
    ...(allowStandalone ? ['choice'] : []),
    ...(alone ? ['account'] : urlLocked ? [] : ['server']),
    ...(askTelemetry || askCrashReports ? ['privacy'] : []),
  ];
}
const FIELDS = { server: 'url', account: 'email' };
let shown = '';

function countSteps() {
  const all = pages();
  const step = byId(shown).querySelector('.step');
  step.textContent = all.length > 1 && all.includes(shown) ? text.step.replace('{n}', all.indexOf(shown) + 1).replace('{total}', all.length) : '';
}
const saveError = document.createElement('div');
saveError.className = 'error';
saveError.setAttribute('role', 'alert');

function show(name) {
  saveError.remove();
  // A line under a field is about what was typed then, not the next time the page shows.
  if (name !== shown) {
    for (const field of Object.values(FIELDS)) setError(field, null);
    setQuestion(null);
  }
  shown = name;
  for (const form of document.forms) form.hidden = form.id !== name;
  countSteps();
  byId(name).querySelector('.page').scrollTop = 0;
  // Screen readers say the heading; the keys below go where they are meant from there.
  byId(name).querySelector('h1').focus();
}
byId('choice').addEventListener('change', countSteps);

// From the heading: Enter goes on, typing goes into the page's field, the arrows to the options.
document.addEventListener('keydown', (event) => {
  if (event.target !== document.body && event.target.tagName !== 'H1') return;
  const field = FIELDS[shown] && byId(FIELDS[shown]);
  if (event.key === 'Enter') {
    event.preventDefault();
    byId(shown).requestSubmit();
  } else if (shown === 'choice' && /^Arrow(?:Up|Down)$/.test(event.key)) {
    event.preventDefault();
    byId('choice').querySelector('input:checked').focus();
  } else if (field && event.key.length === 1 && event.key !== ' ' && !event.altKey && ((!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() === 'v')) {
    // What was typed before is selected, so a new address takes its place.
    field.focus();
    field.select();
  }
});

const ERRORS = { policy: 'policy', insecure: 'insecure', email: 'email', no_jmap: 'noJmap', unreachable: 'unreachable', not_bulwark: 'notBulwark', email_invalid: 'emailInvalid', web_address: 'webAddress' };
/** What an error offers next to its text: Gmail and the like get where to read what works. */
const ERROR_LINKS = {
  noJmap: { label: 'learnMore', run: () => window.bulwarkWelcome.openLink('providers') },
  // A web address in the email field: the server's page, with it filled in.
  webAddress: {
    label: 'serverChoice',
    run: () => {
      if (!urlLocked) byId('url').value = byId('email').value.trim();
      byId('choose-server').checked = true;
      show(urlLocked ? 'choice' : 'server');
    },
  },
};

/** The line under a field, with its link if it has one. Null clears it. */
function setError(field, key) {
  byId(`${field}-error-text`).textContent = key ? text[key] : '';
  const link = key ? ERROR_LINKS[key] : undefined;
  const button = byId(`${field}-error-link`);
  button.hidden = !link;
  button.textContent = link ? text[link.label] : '';
  button.onclick = link ? link.run : null;
  byId(`${field}-error`).hidden = !key;
  if (key) byId(field).setAttribute('aria-invalid', 'true');
  else byId(field).removeAttribute('aria-invalid');
}
for (const field of Object.values(FIELDS)) byId(field).addEventListener('input', () => setError(field, null));

/** "Continue anyway?" is up: the button says so, and the next Continue goes on without a check. */
let askedAnyway = false;
/** The question about an address that leads to a sign-in on another host. Null clears it. */
function setQuestion(host) {
  askedAnyway = host !== null;
  byId('url-question').textContent = askedAnyway ? text.signInElsewhere.replace('{host}', () => host) : '';
  byId('server-continue').textContent = askedAnyway ? text.continueAnyway : text.continueLabel;
}

/** The latest choice sent to main: an earlier answer arriving late is ignored. */
let request = 0;
function cancelChoice() {
  saveError.remove();
  request++;
  byId('status').textContent = '';
  byId(shown).querySelector('.primary').disabled = false;
}
for (const field of Object.values(FIELDS)) byId(field).addEventListener('input', () => {
  cancelChoice();
  setQuestion(null);
});

function showSaveError(form) {
  form.querySelector('.page').append(saveError);
  saveError.textContent = text.saveError;
  saveError.scrollIntoView({ block: 'nearest' });
}

// The connection and any privacy answers are saved together. Only a failed save needs another click.
async function finish(answers) {
  const form = byId(shown);
  if (form.inert) return;
  saveError.remove();
  form.inert = true;
  try {
    const result = await window.bulwarkWelcome.answerPrivacy(answers);
    if (result.ok) return;
    if (result.error === 'superseded') {
      form.inert = false;
      form.querySelector('.primary').disabled = false;
      return;
    }
  } catch {
    // The failed write leaves the same choice available for another attempt.
  }
  form.inert = false;
  form.querySelector('.primary').disabled = false;
  showSaveError(form);
}

/** Sends the choice to main, which checks it. The page after it, or why not. */
async function choose(choice, form) {
  const button = byId(form).querySelector('.primary');
  if (button.disabled || byId(form).inert) return;
  const field = choice.mode === 'instance' ? 'url' : 'email';
  saveError.remove();
  setError(field, null);
  const mine = ++request;
  // Main asks a server first, for up to five seconds.
  if (form === 'server') byId('status').textContent = text.checking;
  button.disabled = true;
  let result = { ok: false };
  try {
    result = await window.bulwarkWelcome.choose(choice);
  } catch {
    if (mine === request) showSaveError(byId(form));
    return;
  } finally {
    if (mine === request) byId('status').textContent = '';
    // Without another page the app opens now, and this window goes.
    if (mine === request && (!result.ok || result.next === 'privacy')) button.disabled = false;
  }
  // The user went back meanwhile, or chose the other way.
  if (mine !== request || result.error === 'superseded') return;
  if (result.ok) {
    if (result.next === 'privacy') show('privacy');
    else if (result.next === 'finish') await finish();
    return;
  }
  if (form === 'choice') show('server');
  if (result.error === 'sign_in_elsewhere') {
    setQuestion(result.host);
    byId(field).focus();
    return;
  }
  setQuestion(null);
  setError(field, ERRORS[result.error] ?? 'invalid');
  byId(field).focus();
}

byId('choice').addEventListener('submit', (event) => {
  event.preventDefault();
  if (byId('choose-alone').checked) show('account');
  else if (urlLocked) void choose({ mode: 'instance', url: byId('url').value }, 'choice');
  else show('server');
});
byId('server').addEventListener('submit', (event) => {
  event.preventDefault();
  void choose({ mode: 'instance', url: byId('url').value, ...(askedAnyway ? { anyway: true } : {}) }, 'server');
});
byId('account').addEventListener('submit', (event) => {
  event.preventDefault();
  void choose({ mode: 'standalone', email: byId('email').value }, 'account');
});
byId('privacy').addEventListener('submit', (event) => {
  event.preventDefault();
  byId('privacy-continue').disabled = true;
  void finish({
    telemetry: byId('telemetry')?.checked === true,
    crashReports: byId('crash')?.checked === true,
  });
});

for (const id of ['server-back', 'account-back']) {
  byId(id)?.addEventListener('click', () => {
    // An answer on its way is for a page that's gone.
    cancelChoice();
    show('choice');
  });
}
// Choosing again there asks main again, which replaces the earlier choice.
byId('privacy-back').addEventListener('click', () => show(pages().at(-2) ?? 'choice'));

// 'org': "Use my organisation's Bulwark instead" is a choice made already.
show(allowStandalone && (page !== 'org' || urlLocked) ? 'choice' : 'server');
