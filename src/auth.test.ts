import { expect, test } from 'bun:test'

import { parseAuthFile } from './auth.ts'

test('parses the Codex auth token and account fields without exposing values', () => {
	const result = parseAuthFile(
		{
			tokens: {
				access_token: 'access-token',
				account_id: 'account-id',
				refresh_token: 'refresh-token',
			},
		},
		'/tmp/auth.json',
	)

	expect(result.ok).toBe(true)
	if (!result.ok) return
	expect(result.value.accessToken).toBe('access-token')
	expect(result.value.accountId).toBe('account-id')
	expect(result.value.refreshToken).toBe('refresh-token')
})

test('rejects incomplete Codex auth files', () => {
	const result = parseAuthFile({ tokens: { access_token: 'access-token' } }, '/tmp/auth.json')

	expect(result.ok).toBe(false)
	if (!result.ok) expect(result.error.status).toBe(500)
})
