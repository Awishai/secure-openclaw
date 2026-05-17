/**
 * Shared helpers for phase tests.
 * Loads YAML/JSON files and exposes small structural assertion utilities.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'
import yaml from 'yaml'

const __filename = fileURLToPath(import.meta.url)
export const __dirname = path.dirname(__filename)
export const repoRoot = path.resolve(__dirname, '..', '..')
export const infraDir = path.join(repoRoot, 'infra')

export function readText (relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

export function readYaml (relPath) {
  return yaml.parse(readText(relPath))
}

export function readYamlAll (relPath) {
  return yaml.parseAllDocuments(readText(relPath)).map(d => d.toJSON())
}

export function readJson (relPath) {
  return JSON.parse(readText(relPath))
}

export function exists (relPath) {
  return fs.existsSync(path.join(repoRoot, relPath))
}

/**
 * Returns true if a binary is callable on PATH.
 */
export function hasBinary (cmd) {
  try {
    const probe = process.platform === 'win32' ? `where ${cmd}` : `command -v ${cmd}`
    execSync(probe, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Runs `kubectl apply --dry-run=client -f <file>` and returns
 * { code, stdout, stderr }. Requires no live cluster.
 */
export function kubectlClientDryRun (absFile) {
  try {
    const out = execSync(`kubectl apply --dry-run=client --validate=false -o name -f "${absFile}"`, {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8'
    })
    return { code: 0, stdout: out, stderr: '' }
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? String(err.message)
    }
  }
}

/**
 * Validates a k8s manifest against the official OpenAPI schemas using
 * kubeconform. Fully offline — no cluster required. CRD schemas are pulled
 * from datreeio/CRDs-catalog so ExternalSecret / ClusterSecretStore etc.
 * are validated structurally.
 */
export function kubeconformValidate (absFile, { kubernetesVersion = '1.32.0' } = {}) {
  const crdSchema = 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'
  const cmd = [
    'kubeconform',
    '-strict',
    '-summary',
    '-kubernetes-version', kubernetesVersion,
    '-schema-location', 'default',
    '-schema-location', `"${crdSchema}"`,
    `"${absFile}"`
  ].join(' ')
  try {
    const out = execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    return { code: 0, stdout: out, stderr: '' }
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? String(err.message)
    }
  }
}

/**
 * Lightweight bash syntax check by scanning for required hardening directives.
 * (We cannot rely on `bash -n` being present on Windows.)
 */
export function shellHardened (text) {
  return /set\s+-[euo]+/.test(text) || /set\s+-e/.test(text)
}
