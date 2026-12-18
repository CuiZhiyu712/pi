// Redacts provider credentials from errors crossing the local HTTP boundary.
/** Remove configured process secrets and credential-shaped text from a diagnostic. */
export function redactDiagnostic(text: string): string {
	for (const [name, value] of Object.entries(process.env)) {
		if (/(KEY|TOKEN|SECRET|PASSWORD)/i.test(name) && value && value.length > 8)
			text = text.replaceAll(value, "[redacted]");
	}
	return text.replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}

/** Format an exception without exposing credentials or non-error thrown objects. */
export function safeError(error: unknown): string {
	return redactDiagnostic(error instanceof Error ? error.message : "Operation failed");
}
