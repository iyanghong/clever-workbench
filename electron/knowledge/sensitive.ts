export const passwordLabel = /^(?:密码|口令|password|passwd|pwd)(?:[（(].*[）)])?$/i;
export const unsupportedLabel =
  /^(?:(?:访问|认证|API|access|auth)[ _-]?)?(?:token|私钥|private[ _-]?key|令牌|密钥|api[_-]?key|access[_-]?key|secret[_-]?key)$/i;
export const privateKeyStart = /-----BEGIN [^-]*PRIVATE KEY-----/;
export const urlCredentials = /[a-z][a-z0-9+.-]*:\/\/[^\s/:]+:([^\s@]+)@/gi;
export const queryCredentials =
  /[?&](?:password|passwd|pwd|token|access_token|refresh_token|api_key|secret)=([^&#\s]+)/gi;
const assignment =
  /(?:密码|口令|password|passwd|pwd|(?:access|refresh|auth|api)[_\- ]?token|token|api[_\- ]?key|私钥|令牌|密钥|secret[_\- ]?key|authorization|secret|private[_\- ]?key)["']?\s*[：:=]\s*\S/i;
const embedded = new RegExp(urlCredentials.source + '|' + queryCredentials.source, 'i');

type SourcePosition =
  | `第 ${number} 行`
  | `第 ${number} 页`
  | `工作表 ${number}${'' | '（隐藏）'}${'' | ` · 第 ${number} 行`}`
  | `幻灯片 ${number}${'' | ' · 讲稿'}`
  | `附加信息 ${number}`;

// Do not accept filenames, sheet names, headings or excerpts in a portable finding.
export const validFinding =
  /^(?:第 \d+ [行页]|工作表 \d+(?:（隐藏）)?(?: · 第 \d+ 行)?|幻灯片 \d+(?: · 讲稿)?|附加信息 \d+) · (?:私钥|地址内嵌凭据|疑似凭据|敏感列头)$/;

export class CredentialInspection {
  readonly findings: string[] = [];

  inspect(value: string, position: SourcePosition) {
    if (!value || this.findings.length >= 12) return;
    for (const raw of value.split(/\r\n?|\n/)) {
      if (this.findings.length >= 12) break;
      const line = raw.trim();
      const type = privateKeyStart.test(line)
        ? '私钥'
        : embedded.test(line)
          ? '地址内嵌凭据'
          : assignment.test(line) || /\bBearer\s+[\w.-]+/i.test(line)
            ? '疑似凭据'
            : line.split(/[,\t|;，]/).some((cell) => {
                  const label = cell.trim().replace(/^["']|[：:"']$/g, '');
                  return passwordLabel.test(label) || unsupportedLabel.test(label);
                })
              ? '敏感列头'
              : null;
      if (type) {
        const finding = `${position} · ${type}`;
        if (!this.findings.includes(finding)) this.findings.push(finding);
      }
    }
  }
}

export function inspectCredentials(lines: Iterable<string>, extra: string[] = []) {
  const inspection = new CredentialInspection();
  let index = 0;
  for (const line of lines) {
    inspection.inspect(line, `第 ${++index} 行`);
    if (inspection.findings.length >= 12) break;
  }
  extra.forEach((value, i) => inspection.inspect(value, `附加信息 ${i + 1}`));
  return inspection.findings;
}
