// E-mail bodies. Plain, short, one button. Task descriptions never go into an
// e-mail: the e-mail says that something arrived and links to it.

import type { AppPlatform } from './custody.ts';
import { esc } from './html.ts';
import { dueLabel, translator, type Locale, type T } from './i18n.ts';
import type { OutgoingMail } from './mail.ts';

function layout(body: string, footer: string): string {
  return `<!doctype html>
<html><body style="margin:0;padding:24px 12px;background:#fbfaf7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#23231f">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e0d8;border-radius:12px;padding:28px">
<div style="font-weight:700;font-size:15px;margin-bottom:20px">e-work <span style="font-weight:500;color:#63625c;font-size:12px">poc</span></div>
${body}
</div>
<p style="max-width:520px;margin:16px auto 0;color:#63625c;font-size:12px;line-height:1.5">${footer}</p>
</body></html>`;
}

function button(href: string, label: string): string {
  return `<p style="margin:24px 0 8px"><a href="${esc(href)}" style="display:inline-block;background:#1d6f56;color:#ffffff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600">${esc(label)}</a></p>`;
}

export function loginCodeEmail(
  locale: Locale,
  input: { to: string; code: string; link: string | null; agentName: string | null },
): OutgoingMail {
  const t = translator(locale);
  const lines = [
    input.agentName ? `<p style="margin:0 0 16px;line-height:1.5">${esc(t('mail.code.agent', { name: input.agentName }))}</p>` : '',
    `<p style="margin:0 0 8px;line-height:1.5">${esc(t('mail.code.intro'))}</p>`,
    `<p style="margin:0;font-size:32px;font-weight:700;letter-spacing:0.18em;font-family:ui-monospace,SFMono-Regular,Menlo,monospace">${esc(input.code)}</p>`,
    input.link ? `<p style="margin:20px 0 0;line-height:1.5">${esc(t('mail.code.link'))}</p>${button(input.link, t('mail.code.button'))}` : '',
  ];
  const text = [
    input.agentName ? t('mail.code.agent', { name: input.agentName }) : '',
    `${t('mail.code.intro')} ${input.code}`,
    input.link ? `${t('mail.code.link')} ${input.link}` : '',
    '',
    t('mail.code.ignore'),
  ]
    .filter((line, i, all) => line !== '' || (i > 0 && all[i - 1] !== ''))
    .join('\n');
  return {
    to: input.to,
    subject: t('mail.code.subject', { code: input.code }),
    text,
    html: layout(lines.join('\n'), esc(t('mail.code.ignore'))),
  };
}

/** The device a code is for, as the e-mail names it: "an iPhone or iPad", "a Mac". */
function deviceLabel(t: T, kind: AppPlatform): string {
  switch (kind) {
    case 'android':
      return t('mail.device.android');
    case 'ios':
      return t('mail.device.ios');
    case 'macos':
      return t('mail.device.macos');
    case 'linux':
      return t('mail.device.linux');
    case 'windows':
      return t('mail.device.windows');
  }
}

/**
 * The code that adds a device to an identity this app keeps (custody). It goes
 * with the three groups of digits the device shows, to compare before the code
 * is typed there, and says plainly never to give the code to anyone. The code
 * stays out of the subject, so it is read here, next to the digits and the
 * warning, and not in a notification preview.
 */
export function deviceCodeEmail(
  locale: Locale,
  input: { to: string; handle: string; code: string; digits: string[]; kind: AppPlatform; settingsUrl: string },
): OutgoingMail {
  const t = translator(locale);
  const intro = t('mail.device.intro', { handle: input.handle, device: deviceLabel(t, input.kind) });
  const digits = input.digits.join(' ');
  const mono = 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace';
  const lines = [
    `<p style="margin:0 0 16px;line-height:1.5">${esc(intro)}</p>`,
    `<p style="margin:0 0 8px;line-height:1.5">${esc(t('mail.device.digits'))}</p>`,
    `<p style="margin:0 0 20px;font-size:22px;font-weight:600;letter-spacing:0.08em;${mono}">${esc(digits)}</p>`,
    `<p style="margin:0 0 8px;line-height:1.5">${esc(t('mail.device.code'))}</p>`,
    `<p style="margin:0;font-size:32px;font-weight:700;letter-spacing:0.18em;${mono}">${esc(input.code)}</p>`,
    `<p style="margin:20px 0 0;line-height:1.5;font-weight:600">${esc(t('mail.device.never'))}</p>`,
    `<p style="margin:12px 0 0;line-height:1.5;color:#63625c">${esc(t('mail.device.expires'))}</p>`,
  ];
  const footer = t('mail.device.ignore', { url: input.settingsUrl });
  return {
    to: input.to,
    subject: t('mail.device.subject', { handle: input.handle }),
    text: [
      intro,
      '',
      t('mail.device.digits'),
      digits,
      '',
      t('mail.device.code'),
      input.code,
      '',
      t('mail.device.never'),
      t('mail.device.expires'),
      '',
      footer,
    ].join('\n'),
    html: layout(lines.join('\n'), esc(footer)),
  };
}

/**
 * For an account with no e-work address yet: there is no identity for a device
 * to enter. `locked` is the rule of a site that gives this account none
 * (`lockRule`), said instead of the way to create one.
 */
export function deviceNoAddressEmail(locale: Locale, input: { to: string; welcomeUrl: string; locked?: string | null }): OutgoingMail {
  const t = translator(locale);
  if (input.locked) {
    const text = t('mail.deviceNone.locked', { rule: input.locked });
    return {
      to: input.to,
      subject: t('mail.deviceNone.lockedSubject'),
      text: [text, '', t('mail.code.ignore')].join('\n'),
      html: layout(`<p style="margin:0;line-height:1.5">${esc(text)}</p>`, esc(t('mail.code.ignore'))),
    };
  }
  const body = [`<p style="margin:0;line-height:1.5">${esc(t('mail.deviceNone.body'))}</p>`, button(input.welcomeUrl, t('mail.deviceNone.button'))].join(
    '\n',
  );
  return {
    to: input.to,
    subject: t('mail.deviceNone.subject'),
    text: [t('mail.deviceNone.body'), input.welcomeUrl, '', t('mail.code.ignore')].join('\n'),
    html: layout(body, esc(t('mail.code.ignore'))),
  };
}

export function newTaskEmail(
  locale: Locale,
  input: {
    to: string;
    sender: string;
    title: string;
    due: string | null;
    url: string;
    isRequest: boolean;
    via: string | null;
    host: string;
    /** Who does the work, when it is not the recipient (a translation key). */
    executorNote?: string | null;
    /** The recipient's time zone, so the due time reads as theirs. */
    timeZone: string;
  },
): OutgoingMail {
  const t = translator(locale);
  const due = input.due ? t('time.due', { when: dueLabel(locale, input.due, input.timeZone).text }) : null;
  const meta = [input.sender, input.via ? t('task.via', { name: input.via }) : null, due].filter(Boolean).join(' · ');
  const note = input.executorNote ? t(input.executorNote, { sender: input.sender }) : '';
  const request = input.isRequest ? t('mail.task.request', { sender: input.sender }) : '';
  const paragraph = (text: string) => (text ? `<p style="margin:16px 0 0;line-height:1.5;color:#63625c">${esc(text)}</p>` : '');
  const body = [
    `<p style="margin:0 0 6px;color:#63625c;font-size:13px">${esc(meta)}</p>`,
    `<p style="margin:0;font-size:20px;font-weight:650;line-height:1.3">${esc(input.title)}</p>`,
    paragraph(note),
    paragraph(request),
    button(input.url, t('mail.task.button')),
  ].join('\n');
  const footer = t('mail.task.footer', { email: input.to, host: input.host });
  return {
    to: input.to,
    subject: t('mail.task.subject', { sender: input.sender, title: input.title }),
    text: [meta, input.title, note, request, input.url, '', footer]
      .filter((line) => line !== '')
      .join('\n\n'),
    html: layout(body, `${esc(footer)} ${esc(t('mail.optout'))}`),
  };
}

export function updateEmail(
  locale: Locale,
  input: { to: string; actor: string; what: string; title: string; url: string; comment: string | null },
): OutgoingMail {
  const t = translator(locale);
  const subject = t('mail.update.subject', { actor: input.actor, what: input.what, title: input.title });
  const body = [
    `<p style="margin:0 0 6px;color:#63625c;font-size:13px">${esc(input.actor)} ${esc(input.what)}</p>`,
    `<p style="margin:0;font-size:18px;font-weight:650;line-height:1.3">${esc(input.title)}</p>`,
    input.comment
      ? `<blockquote style="margin:16px 0 0;padding:10px 14px;border-left:3px solid #e2e0d8;color:#23231f;white-space:pre-wrap">${esc(input.comment.slice(0, 600))}</blockquote>`
      : '',
    button(input.url, t('mail.update.button')),
  ].join('\n');
  return {
    to: input.to,
    subject,
    text: [subject, input.comment ?? '', input.url, '', t('mail.optout')].filter((l) => l !== '').join('\n\n'),
    html: layout(body, esc(t('mail.optout'))),
  };
}
