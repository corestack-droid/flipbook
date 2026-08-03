/**
 * Sending mail.
 *
 * Env-gated the same way storage is: set the provider's key and it sends, leave
 * it unset and it logs. A fresh checkout works with no cloud account, and
 * production changes nothing but environment.
 *
 * Resend because its free tier is 3,000/month on a domain you already own, and
 * the API is one POST — no SDK to keep current. Swapping provider means editing
 * `send` and nothing else.
 */

const FROM = process.env.MAIL_FROM ?? "Quire <noreply@next-stepcoach.com>";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/**
 * @returns true if the mail was handed to a provider. False means it was only
 * logged, which the caller must not treat as failure — a sign-in link that
 * cannot be emailed is still a link, and in development that is the whole flow.
 */
export async function send(mail: Mail): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;

  if (!key) {
    console.log("[mail] no provider configured — would send to %s: %s", mail.to, mail.subject);
    return false;
  }

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: FROM,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
      // A slow provider must not hold a sign-in request open indefinitely.
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      console.error("[mail] provider rejected: %s %s", response.status, await response.text());
      return false;
    }
    return true;
  } catch (error) {
    console.error("[mail] send failed:", error instanceof Error ? error.message : error);
    return false;
  }
}

/**
 * The sign-in link.
 *
 * Plain text and a minimal HTML part. No images, no tracking pixel, no
 * unsubscribe — this is a transactional message with one job, and anything extra
 * is a reason for a spam filter to hold it.
 */
export function loginEmail(to: string, link: string, minutes: number): Mail {
  return {
    to,
    subject: "Your Quire sign-in link",
    text: [
      "Here is your sign-in link:",
      "",
      link,
      "",
      `It works once and expires in ${minutes} minutes.`,
      "If you did not ask for this, you can ignore it — nothing was created.",
    ].join("\n"),
    html: `
      <div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.6;color:#1e293b">
        <p>Here is your sign-in link:</p>
        <p><a href="${link}" style="display:inline-block;background:#0a2540;color:#fff;padding:14px 26px;border-radius:10px;font-weight:600;text-decoration:none">Sign in to Quire</a></p>
        <p style="color:#64748b;font-size:13px">It works once and expires in ${minutes} minutes.<br />
        If you did not ask for this, you can ignore it — nothing was created.</p>
      </div>`,
  };
}
