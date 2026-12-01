import { describe, expect, test } from 'bun:test';
import {
  canLaunchCharacterComputer,
  characterWorkspacePaths,
  COMPUTER_BASE_DIR,
  MAX_CONCURRENT_COMPUTERS,
  nextJobStatus,
  validateComputerJobRequest,
  type ComputerJobStatus,
} from './characterComputersLogic';

const HEALTHY_LAUNCH = {
  activeRunningCount: 0,
  isQuarantined: false,
  ipClass: 'residential_home' as const,
  networkEnabled: true,
};

describe('characterWorkspacePaths', () => {
  test('maps channels 1..1620 to deterministic chXXXX directories', () => {
    expect(characterWorkspacePaths(1)).toEqual({
      channelNumber: 1,
      slug: 'ch0001',
      baseDir: `${COMPUTER_BASE_DIR}/ch0001`,
      workDir: `${COMPUTER_BASE_DIR}/ch0001/work_dir`,
      memoryDir: `${COMPUTER_BASE_DIR}/ch0001/memory`,
      browserProfileDir: `${COMPUTER_BASE_DIR}/ch0001/browser-profile`,
      knowledgeDir: `${COMPUTER_BASE_DIR}/ch0001/knowledge`,
    });
    expect(characterWorkspacePaths(110).slug).toBe('ch0110');
    expect(characterWorkspacePaths(1620).baseDir).toBe('/home/mikee/aitown-computers/ch1620');
  });

  test('rejects out-of-range or non-integer channels', () => {
    expect(() => characterWorkspacePaths(0)).toThrow();
    expect(() => characterWorkspacePaths(1621)).toThrow();
    expect(() => characterWorkspacePaths(12.5)).toThrow();
  });
});

describe('canLaunchCharacterComputer', () => {
  test('allows a healthy residential launch', () => {
    expect(canLaunchCharacterComputer(HEALTHY_LAUNCH)).toEqual({ allowed: true, reasons: [] });
  });

  test('blocks at the 15-running concurrency limit', () => {
    expect(MAX_CONCURRENT_COMPUTERS).toBe(15);
    const atLimit = canLaunchCharacterComputer({
      ...HEALTHY_LAUNCH,
      activeRunningCount: 15,
    });
    expect(atLimit.allowed).toBe(false);
    expect(atLimit.reasons.join(' ')).toContain('Concurrency limit');

    expect(canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, activeRunningCount: 14 }).allowed).toBe(
      true,
    );
  });

  test('blocks quarantined characters', () => {
    const res = canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, isQuarantined: true });
    expect(res.allowed).toBe(false);
    expect(res.reasons.join(' ')).toContain('quarantined');
  });

  test('blocks datacenter and VPN egress when networking is enabled', () => {
    for (const ipClass of ['datacenter', 'vpn', 'unknown'] as const) {
      const res = canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, ipClass });
      expect(res.allowed).toBe(false);
      expect(res.reasons.join(' ')).toContain(ipClass);
    }
    // Offline containers may still run from a datacenter host.
    expect(
      canLaunchCharacterComputer({
        ...HEALTHY_LAUNCH,
        ipClass: 'datacenter',
        networkEnabled: false,
      }).allowed,
    ).toBe(true);
    // Mobile carrier egress is allowed.
    expect(
      canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, ipClass: 'mobile_carrier' }).allowed,
    ).toBe(true);
  });
});

describe('validateComputerJobRequest', () => {
  test('accepts a bounded job and rejects empty prompts / oversized budgets', () => {
    expect(
      validateComputerJobRequest({ prompt: 'summarize the inbox', mode: 'task', timeoutSec: 120, memoryMb: 512 })
        .valid,
    ).toBe(true);

    expect(validateComputerJobRequest({ prompt: '   ' }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'x'.repeat(4001) }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'ok', memoryMb: 1024 }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'ok', timeoutSec: 5 }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'ok', mode: 'root' }).valid).toBe(false);
  });
});

describe('nextJobStatus', () => {
  test('walks the queued -> claimed -> running -> completed lifecycle', () => {
    let status: ComputerJobStatus = 'queued';
    status = nextJobStatus(status, 'claim');
    expect(status).toBe('claimed');
    status = nextJobStatus(status, 'start');
    expect(status).toBe('running');
    status = nextJobStatus(status, 'complete');
    expect(status).toBe('completed');
  });

  test('supports failure, requeue, cancel, and rejects illegal transitions', () => {
    expect(nextJobStatus('running', 'fail')).toBe('failed');
    expect(nextJobStatus('failed', 'requeue')).toBe('queued');
    expect(nextJobStatus('queued', 'cancel')).toBe('cancelled');
    expect(() => nextJobStatus('queued', 'complete')).toThrow();
    expect(() => nextJobStatus('completed', 'claim')).toThrow();
    expect(() => nextJobStatus('cancelled', 'start')).toThrow();
  });
});
