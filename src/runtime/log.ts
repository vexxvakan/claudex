import { inspect } from 'node:util'

export type RuntimeLogFields = Readonly<Record<string, boolean | number | string | null>>
export type RuntimeLogLevel = 'error' | 'info' | 'warning'
export type RuntimeLogFormat = 'json' | 'pretty'
export type RuntimeLogger = (
	event: string,
	fields: RuntimeLogFields,
	level?: RuntimeLogLevel,
) => void

interface RuntimeLoggingOptions {
	readonly colors?: boolean
	readonly format?: RuntimeLogFormat
}

interface FormatLogOptions extends RuntimeLoggingOptions {
	readonly level?: RuntimeLogLevel
	readonly timestamp?: string
}

const categoryColors: Readonly<Record<string, string>> = {
	claude: '245;158;11',
	codex: '167;139;250',
	config: '251;191;36',
	request: '34;211;238',
	server: '56;189;248',
	token_count: '52;211;153',
}
const levelStyles = {
	error: { color: '251;113;133', icon: '✖' },
	info: { color: '74;222;128', icon: '◆' },
	warning: { color: '251;191;36', icon: '▲' },
} as const
let isConfigured = false
let logging: Required<RuntimeLoggingOptions> = { colors: true, format: 'pretty' }

const paint = (text: string, prefix: string, colors: boolean): string => {
	return colors ? `${prefix}${text}\u001b[0m` : text
}

const logMessage = (event: string): string => {
	const [, ...parts] = event.split('.')
	return parts.length === 0 ? event : parts.join('.')
}

const fieldLines = (fields: RuntimeLogFields, colors: boolean): readonly string[] => {
	const entries = Object.entries(fields)
	return entries.map(([field, value], index) => {
		const branch = index === entries.length - 1 ? '└─' : '├─'
		const label = paint(`${branch} ${field}`, '\u001b[2m\u001b[38;2;148;163;184m', colors)
		return `  ${label}: ${inspect(value, {
			breakLength: Number.POSITIVE_INFINITY,
			colors,
			compact: true,
			depth: 2,
			getters: false,
			showProxy: false,
		})}`
	})
}

export const formatLog = (
	event: string,
	fields: RuntimeLogFields,
	options: FormatLogOptions = {},
): string => {
	const timestamp = options.timestamp ?? new Date().toISOString()
	if (options.format === 'json') return JSON.stringify({ event, timestamp, ...fields })
	const colors = options.colors ?? true
	const level = options.level ?? 'info'
	const category = event.split('.')[0] ?? 'runtime'
	const style = levelStyles[level]
	const header = [
		paint(timestamp, '\u001b[2m\u001b[38;2;100;116;139m', colors),
		style.icon,
		paint(level, `\u001b[1m\u001b[4m\u001b[38;2;${style.color}m`, colors),
		paint(
			`claudex › ${category}`,
			`\u001b[1m\u001b[3m\u001b[38;2;${categoryColors[category] ?? '148;163;184'}m`,
			colors,
		),
		paint(logMessage(event), '\u001b[38;2;226;232;240m', colors),
	].join(' ')
	return [header, ...fieldLines(fields, colors)].join('\n')
}

export const configureLogging = (options: RuntimeLoggingOptions = {}): void => {
	if (isConfigured) return
	logging = {
		colors: options.colors ?? Bun.env.NO_COLOR === undefined,
		format: options.format ?? (Bun.env.CLAUDEX_LOG_FORMAT === 'json' ? 'json' : 'pretty'),
	}
	isConfigured = true
}

export const writeLog: RuntimeLogger = (event, fields, level = 'info') => {
	configureLogging()
	process.stdout.write(`${formatLog(event, fields, { ...logging, level })}\n`)
}
