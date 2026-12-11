import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'

for (const [mode, status, message] of [
  ['no-env', 1, /otter-buddy\.env 缺失/],
  ['current-private', 77, /build reached/],
  ['current-readonly', 1, /配置文件必须可写/],
  ['parent-readonly', 1, /配置父目录必须可写/],
  ['legacy-only', 77, /build reached/],
  ['config-symlink', 1, /不是符号链接/],
  ['no-config', 1, /没有可导入/],
] as const) {
  test(`ECS preflight: ${mode}`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'ecs-preflight-'))
    try {
      const helper = join(dir, 'ssh')
      // Execute the actual remote command locally. Model permission-specific outcomes without root.
      writeFileSync(helper, `#!/bin/bash
sudo() {
  local user=root
  if [ "$1" = -u ]; then user=$2; shift 2; fi
  [ "$1" = test ] || return 99
  shift
  local neg=0
  if [ "$1" = '!' ]; then neg=1; shift; fi
  local result=1
  case "$2:$1" in
    /etc/otter-buddy.env:*) [ "$MODE" != no-env ] && result=0 ;;
    /etc/otter-buddy/config.yaml:*) [ "$MODE" = legacy-only ] && result=0 ;;
    /var/lib/otter-buddy/config.yaml:-L) [ "$MODE" = config-symlink ] && result=0 ;;
    /var/lib/otter-buddy:-e) [ "$MODE" != legacy-only ] && result=0 ;;
    /var/lib/otter-buddy:-d) [ "$MODE" != legacy-only ] && result=0 ;;
    /var/lib/otter-buddy:-w|/var/lib/otter-buddy:-x) [ "$MODE" != parent-readonly ] && [ "$user" = otter ] && result=0 ;;
    /var/lib/otter-buddy/config.yaml:-e) case "$MODE" in current-*|parent-readonly) result=0 ;; esac ;;
    /var/lib/otter-buddy/config.yaml:-w) [ "$MODE" != current-readonly ] && [ "$user" = otter ] && result=0 ;;
    /var/lib/otter-buddy/config.yaml:*)
      case "$MODE" in current-*|parent-readonly) [ "$user" = otter ] && result=0 ;; esac ;;
  esac
  return $((result ^ neg))
}
export -f sudo
exec bash -c "$1"
`)
      // deploy.sh calls `sh <helper>`; nested bash implements only the simulated sudo.
      writeFileSync(join(dir, 'helper-sh'), `exec bash '${helper}' "$@"\n`)
      writeFileSync(join(dir, 'npm'), '#!/bin/sh\necho build reached\nexit 77\n', { mode: 0o700 })
      const result = spawnSync('bash', ['deploy/ecs/deploy.sh'], {
        encoding: 'utf8', env: { ...process.env, MODE: mode, DEPLOY_KEY: join(dir, 'helper-sh'), PATH: `${dir}:${process.env.PATH}` },
      })
      assert.equal(result.status, status, result.stdout + result.stderr)
      assert.match(result.stdout + result.stderr, message)
      if (status !== 77) assert.doesNotMatch(result.stdout, /build reached/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
