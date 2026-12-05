import { createHash } from "node:crypto";
import type { ISendMailRequest, SanitizedMailPayload } from "./mail.types.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return email.length > 0 && email.length <= 254 && EMAIL_RE.test(email);
}

/**
 * Strips CR/LF characters to prevent SMTP/email header injection.
 */
export function stripHeaderInjection(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Escapes HTML special characters for user-supplied template variables.
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Normalizes, validates, and deduplicates recipients across to, cc, and bcc.
 * SendGrid rejects requests where the same address appears in multiple recipient arrays.
 */
export function deduplicateRecipients(input: {
  to: string | string[];
  cc?: string[];
  bcc?: string[];
}): { to: string[]; cc: string[]; bcc: string[] } {
  const seen = new Set<string>();
  const rawTo = Array.isArray(input.to) ? input.to : [input.to];

  const filterList = (list: string[] | undefined): string[] => {
    if (!list) return [];
    const out: string[] = [];
    for (const raw of list) {
      const normalized = normalizeEmail(raw);
      if (!isValidEmail(normalized)) {
        throw new Error(`Invalid email address: ${raw}`);
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    return out;
  };

  const to = filterList(rawTo);
  if (to.length === 0) {
    throw new Error("At least one valid 'to' recipient is required");
  }
  const cc = filterList(input.cc);
  const bcc = filterList(input.bcc);

  return { to, cc, bcc };
}

export function estimatePayloadBytes(payload: SanitizedMailPayload): number {
  const parts = [
    payload.subject,
    payload.html,
    payload.text ?? "",
    payload.from,
    payload.replyTo ?? "",
    ...payload.to,
    ...payload.cc,
    ...payload.bcc,
  ];
  return parts.reduce(
    (sum, part) => sum + Buffer.byteLength(part, "utf8"),
    0,
  );
}

export function validateAndSanitizeMailRequest(
  req: ISendMailRequest,
  defaultFrom: string,
  maxPayloadBytes: number,
): SanitizedMailPayload {
  const idempotencyKey = req.idempotencyKey.trim();
  if (!idempotencyKey) {
    throw new Error("idempotencyKey is required");
  }

  const from = normalizeEmail(stripHeaderInjection(req.from ?? defaultFrom));
  if (!isValidEmail(from)) {
    throw new Error(`Invalid 'from' email address: ${from}`);
  }

  let replyTo: string | undefined;
  if (req.replyTo) {
    replyTo = normalizeEmail(stripHeaderInjection(req.replyTo));
    if (!isValidEmail(replyTo)) {
      throw new Error(`Invalid 'replyTo' email address: ${replyTo}`);
    }
  }

  const subject = stripHeaderInjection(req.subject);
  if (!subject) {
    throw new Error("Email subject cannot be empty");
  }

  if (!req.html.trim()) {
    throw new Error("Email html body cannot be empty");
  }

  const recipients = deduplicateRecipients({
    to: req.to,
    cc: req.cc,
    bcc: req.bcc,
  });

  const sanitized: SanitizedMailPayload = {
    idempotencyKey,
    version: req.version ?? 1,
    category: req.category,
    to: recipients.to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    from,
    replyTo,
    subject,
    html: req.html,
    text: req.text,
    correlationId: req.correlationId,
  };

  const sizeBytes = estimatePayloadBytes(sanitized);
  if (sizeBytes > maxPayloadBytes) {
    throw new Error(
      `Email payload size (${sizeBytes} bytes) exceeds limit (${maxPayloadBytes} bytes)`,
    );
  }

  return sanitized;
}

export function hashRecipientForLog(email: string): string {
  return createHash("sha256")
    .update(normalizeEmail(email))
    .digest("hex")
    .slice(0, 12);
}
