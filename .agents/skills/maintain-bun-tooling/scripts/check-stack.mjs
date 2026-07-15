#!/usr/bin/env node

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const root = path.resolve(process.argv[2] ?? process.cwd())
const failures = []

function read(relativePath) {
	const absolutePath = path.join(root, relativePath)
	if (!existsSync(absolutePath)) {
		failures.push(`missing ${relativePath}`)
		return ''
	}
	return readFileSync(absolutePath, 'utf8')
}

let packageJson = {}
try {
	packageJson = JSON.parse(read('package.json'))
} catch (error) {
	failures.push(`invalid package.json: ${error.message}`)
}

const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const directDependencies = {
	...packageJson.dependencies,
	...packageJson.devDependencies,
}

for (const [name, version] of Object.entries(directDependencies)) {
	if (typeof version !== 'string' || !exactVersion.test(version)) {
		failures.push(`${name} must use an exact numeric version, found ${JSON.stringify(version)}`)
	}
}

if (!existsSync(path.join(root, 'bun.lock'))) failures.push('missing bun.lock')
for (const lockfile of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
	if (existsSync(path.join(root, lockfile)))
		failures.push(`unexpected competing lockfile ${lockfile}`)
}
if (packageJson.packageManager && !String(packageJson.packageManager).startsWith('bun@')) {
	failures.push(`packageManager must name Bun, found ${packageJson.packageManager}`)
}

const requiredScripts = {
	dev: 'vite',
	build: 'tsc -b && vite build',
	check: 'tsc -b --pretty false',
	tauri: 'tauri',
	'tauri:dev': 'tauri dev',
	'tauri:build': 'tauri build',
}
for (const [name, command] of Object.entries(requiredScripts)) {
	if (packageJson.scripts?.[name] !== command) {
		failures.push(`package script ${name} must be ${JSON.stringify(command)}`)
	}
}

const justfile = read('Justfile')
for (const recipe of ['dev', 'check', 'test', 'build', 'fmt']) {
	if (!new RegExp(`^${recipe}:`, 'm').test(justfile))
		failures.push(`Justfile is missing ${recipe}: recipe`)
}

if (directDependencies.react !== directDependencies['react-dom']) {
	failures.push('react and react-dom versions must match')
}
if (directDependencies.tailwindcss !== directDependencies['@tailwindcss/vite']) {
	failures.push('tailwindcss and @tailwindcss/vite versions must match')
}

if (failures.length) {
	for (const failure of failures) console.error(`error: ${failure}`)
	process.exit(1)
}

const stack = [
	['react', directDependencies.react],
	['@tanstack/react-router', directDependencies['@tanstack/react-router']],
	['@tanstack/react-query', directDependencies['@tanstack/react-query']],
	['@base-ui/react', directDependencies['@base-ui/react']],
	['tailwindcss', directDependencies.tailwindcss],
	['vite', directDependencies.vite],
	['typescript', directDependencies.typescript],
]
console.log('Stack check passed with exact direct dependency versions:')
for (const [name, version] of stack) console.log(`  ${name} ${version}`)
