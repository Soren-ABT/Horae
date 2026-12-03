import { createHash } from 'node:crypto';
import { canonicalJson } from '../../contracts/src/index.js';
import { DOCKER_DEFAULT_SECCOMP_PROFILE } from './vendor/docker-default-seccomp.js';

export const SECCOMP_SOURCE_COMMIT = '6fe7deb1b9fb7c0397a4593480d7d22b9ee8caef';
export const FORBIDDEN_TRACE_SYSCALLS = Object.freeze([
  'ptrace',
  'process_vm_readv',
  'process_vm_writev',
  'pidfd_getfd',
  'process_madvise',
  'kcmp',
]);
// Preserve the pinned Docker allowlist and default-deny action; only subtract access.
// Kernel >= 4.8 Docker defaults allow ptrace/process_vm_writev even without CAP_SYS_PTRACE.
const baseline = structuredClone(DOCKER_DEFAULT_SECCOMP_PROFILE);
if (baseline.defaultAction !== 'SCMP_ACT_ERRNO') throw new Error('SECCOMP_DEFAULT_MUST_DENY');
baseline.syscalls = baseline.syscalls
  .map((rule) => ({
    ...rule,
    names: rule.names.filter((name) => !FORBIDDEN_TRACE_SYSCALLS.includes(name)),
  }))
  .filter((rule) => rule.names.length > 0);
export const EXECUTION_SECCOMP_JSON = canonicalJson(baseline);
export const EXECUTION_SECCOMP_HASH = createHash('sha256')
  .update(EXECUTION_SECCOMP_JSON)
  .digest('hex');

// Moby v28.3.1 default static masks, plus PID 1 and the CPU parent directory.
// The latter covers all of Moby's host-dependent per-CPU thermal_throttle masks.
export const EXECUTION_MASKED_PATHS = Object.freeze([
  '/proc/asound',
  '/proc/acpi',
  '/proc/interrupts',
  '/proc/kcore',
  '/proc/keys',
  '/proc/latency_stats',
  '/proc/timer_list',
  '/proc/timer_stats',
  '/proc/sched_debug',
  '/proc/scsi',
  '/sys/firmware',
  '/sys/devices/virtual/powercap',
  '/sys/devices/system/cpu',
  '/proc/1',
]);
export const EXECUTION_READONLY_PATHS = Object.freeze([
  '/proc/bus',
  '/proc/fs',
  '/proc/irq',
  '/proc/sys',
  '/proc/sysrq-trigger',
]);
