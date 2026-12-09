const SECRET = /\b(?:(?:sk|pk|xox[abp])[-_]|gh[op]_|AIza)[-\w]{12,}/gu;

export const redactSecrets = (text: string) => text.replaceAll(SECRET, "[redacted]");
