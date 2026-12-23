import { describe, expect, it } from 'vitest'
import { describePdfError, errorName } from './pdfErrors'

function namedError(name: string, message = ''): Error {
  const error = new Error(message)
  error.name = name
  return error
}

describe('errorName', () => {
  it('reads names from error-like objects only', () => {
    expect(errorName(namedError('PasswordException'))).toBe('PasswordException')
    expect(errorName({ name: 'InvalidPDFException' })).toBe('InvalidPDFException')
    expect(errorName(new Error('plain'))).toBe('Error')
    expect(errorName('text')).toBe('')
    expect(errorName(null)).toBe('')
    expect(errorName(undefined)).toBe('')
  })
})

describe('describePdfError', () => {
  it('describes PasswordException as password-protected', () => {
    expect(describePdfError(namedError('PasswordException', 'No password given'))).toEqual({
      title: 'This PDF is password-protected',
      description:
        'Password-protected PDFs are not supported in the built-in viewer. Open the file with its default app instead.',
    })
  })

  it('describes InvalidPDFException as corrupt or incomplete', () => {
    expect(describePdfError(namedError('InvalidPDFException', 'Invalid PDF structure'))).toEqual({
      title: 'This file is not a valid PDF',
      description:
        'The document may be corrupt or incomplete. Open it with its default app to inspect or repair it.',
    })
  })

  it('uses a generic title and the Error message for other failures', () => {
    expect(describePdfError(new Error('Failed to fetch document'))).toEqual({
      title: 'Could not open this PDF',
      description: 'Failed to fetch document',
    })
  })

  it('falls back to a default description when the Error message is empty', () => {
    expect(describePdfError(new Error(''))).toEqual({
      title: 'Could not open this PDF',
      description: 'The document could not be loaded. Open it with its default app instead.',
    })
  })

  it('handles non-Error values', () => {
    expect(describePdfError('network failed')).toEqual({
      title: 'Could not open this PDF',
      description: 'network failed',
    })
    expect(describePdfError(null)).toEqual({
      title: 'Could not open this PDF',
      description: 'null',
    })
    expect(describePdfError(undefined)).toEqual({
      title: 'Could not open this PDF',
      description: 'undefined',
    })
    expect(describePdfError(42)).toEqual({
      title: 'Could not open this PDF',
      description: '42',
    })
  })

  it('recognizes named non-Error objects with a matching name', () => {
    expect(describePdfError({ name: 'PasswordException' })).toEqual({
      title: 'This PDF is password-protected',
      description:
        'Password-protected PDFs are not supported in the built-in viewer. Open the file with its default app instead.',
    })
    expect(describePdfError({ name: 'InvalidPDFException' })).toEqual({
      title: 'This file is not a valid PDF',
      description:
        'The document may be corrupt or incomplete. Open it with its default app to inspect or repair it.',
    })
  })
})
