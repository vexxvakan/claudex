export interface AppServerProcess {
	readonly exited: Promise<number>
	readonly stderr: ReadableStream<Uint8Array> | number | null
	readonly stdout: ReadableStream<Uint8Array>
	readonly stdin: {
		end: () => void
		flush: () => number | Promise<number>
		write: (value: string) => number
	}
	kill: (signal?: number | NodeJS.Signals) => void
}

export type AppServerSpawn = (
	command: readonly string[],
	environment: Readonly<Record<string, string | undefined>>,
) => AppServerProcess

export const createAppServerCommand = (executable: string, modelCatalog: string): string[] => [
	executable,
	'app-server',
	'--stdio',
	'-c',
	'analytics.enabled=false',
	'-c',
	'project_doc_max_bytes=0',
	'-c',
	`model_catalog_json=${JSON.stringify(modelCatalog)}`,
	'--disable',
	'shell_tool',
	'--disable',
	'unified_exec',
	'--disable',
	'apply_patch_freeform',
	'--disable',
	'apps',
	'--disable',
	'plugins',
	'--disable',
	'remote_plugin',
	'--disable',
	'multi_agent',
	'--disable',
	'multi_agent_v2',
]

export const spawnAppServerProcess: AppServerSpawn = (command, environment) =>
	Bun.spawn({
		cmd: [...command],
		env: { ...environment },
		stderr: 'pipe',
		stdin: 'pipe',
		stdout: 'pipe',
	}) as AppServerProcess
