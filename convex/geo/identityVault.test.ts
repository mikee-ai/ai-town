import { describe, expect, test } from '@jest/globals';
import {
  constantTimeEqual,
  generateTotpCode,
  maskEmail,
  maskIccid,
  maskLpaUri,
  maskPhone,
  maskSecret,
  normalizeGmailAddress,
  normalizeIccid,
  normalizeNanpPhone,
  normalizeTotpSecret,
  parseOrBuildLpa,
  redactAuditDetails,
  validateCarrier,
} from './identityVault';

describe('identityVault — eSIM & NANP phone validation', () => {
  test('normalizes valid 10- and 11-digit NANP numbers to +1XXXXXXXXXX', () => {
    expect(normalizeNanpPhone('(843) 628-4192')).toBe('+18436284192');
    expect(normalizeNanpPhone('1-704-392-8810')).toBe('+17043928810');
    expect(normalizeNanpPhone('+14802917745')).toBe('+14802917745');
  });

  test('rejects invalid NANP area/exchange, N11, toll-free, fictional 555-01xx, and 0000 lines', () => {
    expect(() => normalizeNanpPhone('')).toThrow(/phone/i);
    expect(() => normalizeNanpPhone('12345')).toThrow(/10-digit/i);
    expect(() => normalizeNanpPhone('+10843291882')).toThrow(/area code/i);
    expect(() => normalizeNanpPhone('+18431291882')).toThrow(/exchange/i);
    expect(() => normalizeNanpPhone('+18439118821')).toThrow(/N11/i);
    expect(() => normalizeNanpPhone('+18005551212')).toThrow(/toll-free/i);
    expect(() => normalizeNanpPhone('+18884443322')).toThrow(/toll-free/i);
    expect(() => normalizeNanpPhone('+18435550142')).toThrow(/555-01xx/i);
    expect(() => normalizeNanpPhone('+18436280000')).toThrow(/0000/i);
  });

  test('accepts real MNO/MVNO carriers and refuses VOIP providers', () => {
    expect(validateCarrier('  T-Mobile  ')).toBe('T-Mobile');
    expect(validateCarrier('US Mobile')).toBe('US Mobile');
    expect(validateCarrier('Mint Mobile')).toBe('Mint Mobile');
    expect(() => validateCarrier('')).toThrow(/carrier/i);
    expect(() => validateCarrier('Google Voice')).toThrow(/VOIP/i);
    expect(() => validateCarrier('Twilio Wireless')).toThrow(/VOIP/i);
    expect(() => validateCarrier('TextNow')).toThrow(/VOIP/i);
    expect(() => validateCarrier('Bandwidth.com')).toThrow(/VOIP/i);
  });

  test('validates telecom ICCIDs (89...) and parses/builds LPA:1$ activation strings', () => {
    expect(normalizeIccid('8901 2608 8227 1839 401')).toBe('8901260882271839401');
    expect(normalizeIccid(undefined)).toBeUndefined();
    expect(() => normalizeIccid('1234567890123456789')).toThrow(/89/);
    expect(() => normalizeIccid('8901234')).toThrow(/18/);

    const parsed = parseOrBuildLpa({
      lpaUri: 'LPA:1$t-mobile.idemia.io$ABCD-1234-EFGH-5678',
    });
    expect(parsed).toEqual({
      lpaUri: 'LPA:1$t-mobile.idemia.io$ABCD-1234-EFGH-5678',
      smdpAddress: 't-mobile.idemia.io',
      matchingId: 'ABCD-1234-EFGH-5678',
    });

    const built = parseOrBuildLpa({
      smdpAddress: 'rsp.truphone.com',
      matchingId: 'MATCH-9988',
    });
    expect(built).toEqual({
      lpaUri: 'LPA:1$rsp.truphone.com$MATCH-9988',
      smdpAddress: 'rsp.truphone.com',
      matchingId: 'MATCH-9988',
    });

    expect(() => parseOrBuildLpa({ lpaUri: 'https://bad.example' })).toThrow(/LPA:1\$/);
    expect(() => parseOrBuildLpa({ smdpAddress: 'bad host/path', matchingId: 'X' })).toThrow(/SM-DP\+/i);
  });
});

describe('identityVault — Gmail, RFC 6238 TOTP, auth, and masking', () => {
  test('normalizes Gmail and Workspace addresses and computes canonical inbox key', () => {
    const g1 = normalizeGmailAddress('  Luca.Floyd+ch110@Gmail.com ');
    expect(g1.email).toBe('luca.floyd+ch110@gmail.com');
    expect(g1.inboxKey).toBe('lucafloyd@gmail.com');
    expect(g1.isConsumerGmail).toBe(true);

    const ws = normalizeGmailAddress('Callie.Love@aitown.ai');
    expect(ws.email).toBe('callie.love@aitown.ai');
    expect(ws.inboxKey).toBe('callie.love@aitown.ai');
    expect(ws.isConsumerGmail).toBe(false);

    expect(() => normalizeGmailAddress('not-an-email')).toThrow(/email/i);
    expect(() => normalizeGmailAddress('bad space@gmail.com')).toThrow(/email/i);
  });

  test('normalizes Base32 TOTP secrets and computes RFC 6238 6-digit codes deterministically', () => {
    // RFC 6238 / RFC 4226 standard test seed "12345678901234567890" -> Base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const secret = normalizeTotpSecret('gezd gnbv gy3t qojq gezd gnbv gy3t qojq');
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    // At t = 59s (counter = 1), RFC 6238 SHA1 6-digit code is 287082
    const rfc59 = generateTotpCode(secret!, 59_000);
    expect(rfc59.code).toBe('287082');
    expect(rfc59.remainingSeconds).toBe(1);

    // At t = 1111111109s, RFC 6238 SHA1 6-digit code is 081804
    const rfc111 = generateTotpCode(secret!, 1_111_111_109_000);
    expect(rfc111.code).toBe('081804');

    expect(() => normalizeTotpSecret('not-base32-0189!')).toThrow(/Base32/i);
    expect(() => normalizeTotpSecret('JBSWY3DP')).toThrow(/16/);
  });

  test('constantTimeEqual and redaction/masking helpers never leak raw secrets', () => {
    expect(constantTimeEqual('alpha-secret-token', 'alpha-secret-token')).toBe(true);
    expect(constantTimeEqual('alpha-secret-token', 'alpha-secret-tokeN')).toBe(false);
    expect(constantTimeEqual('short', 'longer-token')).toBe(false);
    expect(constantTimeEqual('', 'nonempty')).toBe(false);

    expect(maskPhone('+18436284192')).toBe('+1 (843) ***-4192');
    expect(maskIccid('8901260882271839401')).toBe('8901***********9401');
    expect(maskLpaUri('LPA:1$t-mobile.idemia.io$ABCD-1234-EFGH-5678')).toBe('LPA:1$t-mobile.idemia.io$****5678');
    expect(maskEmail('luca.floyd@gmail.com')).toBe('lu***d@gmail.com');
    expect(maskSecret('super-secret-value')).toBe('********');

    const redacted = redactAuditDetails({
      hubSlug: 'charleston',
      idx: 4,
      carrier: 'T-Mobile',
      phoneNumber: '+18436284192',
      password: 'my-raw-password-1234',
      appPassword: 'abcd efgh ijkl mnop',
      totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      matchingId: 'ABCD-1234',
      lpaUri: 'LPA:1$t-mobile.idemia.io$ABCD-1234',
      oauthRefreshToken: '1//0gabcdef',
    });
    expect(redacted.carrier).toBe('T-Mobile');
    expect(redacted.phoneNumber).toBe('+1 (843) ***-4192');
    expect(JSON.stringify(redacted)).not.toContain('my-raw-password-1234');
    expect(JSON.stringify(redacted)).not.toContain('GEZDGNBVGY3TQOJQ');
    expect(JSON.stringify(redacted)).not.toContain('ABCD-1234');
    expect(JSON.stringify(redacted)).not.toContain('1//0gabcdef');
  });
});
