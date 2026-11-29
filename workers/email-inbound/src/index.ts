import PostalMime from 'postal-mime';

export interface Env {
  AITOWN_ADMIN_TOKEN: string;
  AITOWN_INBOUND_URL?: string;
}

interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export default {
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (!env.AITOWN_ADMIN_TOKEN) {
      message.setReject('Inbound bridge not configured');
      return;
    }

    const raw = await new Response(message.raw).arrayBuffer();
    const parser = new PostalMime();
    const parsed = await parser.parse(raw);

    const toAddress = (message.to || parsed.to?.[0]?.address || '').trim();
    const fromAddress = (message.from || parsed.from?.address || '').trim();
    const subject = (parsed.subject || message.headers.get('subject') || '').trim().slice(0, 200);
    const textBody = (parsed.text || stripHtml(parsed.html || '') || '(empty message)')
      .trim()
      .slice(0, 4000);
    const externalId = (parsed.messageId || message.headers.get('message-id') || '').trim() || undefined;
    const authResults = message.headers.get('authentication-results') || '';
    const senderAuthenticated =
      /\bspf=pass\b/i.test(authResults) || /\bdkim=pass\b/i.test(authResults);

    const endpoint = env.AITOWN_INBOUND_URL || 'https://aitown.tv/admin-api/comms/inbound';
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.AITOWN_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({
        channel: 'gmail',
        toAddress,
        fromAddress,
        subject,
        body: textBody,
        externalId,
      }),
    });

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 200);
      if (res.status === 400 || res.status === 404) {
        message.setReject(`Recipient not found (${res.status}): ${errText}`);
        return;
      }
      throw new Error(`Inbound bridge returned ${res.status}: ${errText}`);
    }
  },
};
