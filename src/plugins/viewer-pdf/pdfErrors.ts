export interface PdfErrorInfo {
  title: string
  description: string
}

export function errorName(error: unknown): string {
  if (error && typeof error === 'object' && 'name' in error) {
    return String((error as { name: unknown }).name)
  }
  return ''
}

export function describePdfError(error: unknown): PdfErrorInfo {
  const name = errorName(error)
  const message = error instanceof Error ? error.message : String(error)
  if (name === 'PasswordException') {
    return {
      title: 'This PDF is password-protected',
      description:
        'Password-protected PDFs are not supported in the built-in viewer. Open the file with its default app instead.',
    }
  }
  if (name === 'InvalidPDFException') {
    return {
      title: 'This file is not a valid PDF',
      description:
        'The document may be corrupt or incomplete. Open it with its default app to inspect or repair it.',
    }
  }
  return {
    title: 'Could not open this PDF',
    description:
      message || 'The document could not be loaded. Open it with its default app instead.',
  }
}
