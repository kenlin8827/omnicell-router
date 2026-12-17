import { afterEach, describe, expect, test } from 'bun:test';
import {
  classifyLinuxRotational,
  detectStorageForPath,
  isNetworkFsType,
  parseLinuxMountFsType,
  parseMacDiskutilOutput,
  parseWindowsStorageOutput,
  resetStorageProbeCache,
  setStorageProbeForTests,
} from '../../src/local/storage.js';

afterEach(() => {
  setStorageProbeForTests(null);
  resetStorageProbeCache();
});

describe('parseWindowsStorageOutput', () => {
  test('classifies HDD, NVMe SSD, SpindleSpeed fallback, and mapped network drives', () => {
    const sample = [
      'D|HDD|SATA|Unknown|ST4000DM004-2U9104',
      'C|SSD|NVMe|0|ZHITAI TiPlus7100 1TB',
      'E|Unspecified|USB|7200|WD Elements 2620',
      'F|Unspecified|NVMe|0|WD Black SN850X',
      'Z|NETWORK|network||\\\\nas\\llm-models',
      'bad-line',
    ].join('\n');

    const map = parseWindowsStorageOutput(sample);
    expect(map.get('D:')).toEqual({
      media: 'hdd',
      bus: 'sata',
      mount: 'D:',
      device: 'ST4000DM004-2U9104',
    });
    expect(map.get('C:')).toEqual({
      media: 'ssd',
      bus: 'nvme',
      mount: 'C:',
      device: 'ZHITAI TiPlus7100 1TB',
    });
    expect(map.get('E:')).toEqual({
      media: 'hdd',
      bus: 'usb',
      mount: 'E:',
      device: 'WD Elements 2620',
    });
    expect(map.get('F:')).toEqual({
      media: 'ssd',
      bus: 'nvme',
      mount: 'F:',
      device: 'WD Black SN850X',
    });
    expect(map.get('Z:')).toEqual({
      media: 'network',
      bus: 'network',
      mount: 'Z:',
      device: '\\\\nas\\llm-models',
    });
    expect(map.size).toBe(5);
  });
});

describe('parseMacDiskutilOutput', () => {
  test('identifies Apple Fabric / NVMe SSD and external spinning HDD', () => {
    const macSsd = [
      '   Device / Media Name:    APPLE SSD AP1024Z',
      '   Protocol:               Apple Fabric',
      '   Solid State:            Yes',
      '   Mount Point:            /System/Volumes/Data',
    ].join('\n');
    expect(parseMacDiskutilOutput(macSsd)).toEqual({
      media: 'ssd',
      bus: 'apple',
      mount: '/System/Volumes/Data',
      device: 'APPLE SSD AP1024Z',
    });

    const macHdd = [
      '   Device / Media Name:    Seagate Expansion HDD',
      '   Protocol:               USB',
      '   Solid State:            No',
      '   Mount Point:            /Volumes/Models',
    ].join('\n');
    expect(parseMacDiskutilOutput(macHdd)).toEqual({
      media: 'hdd',
      bus: 'usb',
      mount: '/Volumes/Models',
      device: 'Seagate Expansion HDD',
    });
  });
});

describe('Linux mountinfo and rotational classification', () => {
  test('picks longest mount prefix with escaped spaces and flags network filesystems', () => {
    const mountinfo = [
      '22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw',
      '84 22 0:47 / /mnt/My\\040Models rw,relatime shared:2 - nfs4 10.0.0.2:/models rw',
      '90 22 8:16 / /mnt/hdd rw,relatime shared:3 - ext4 /dev/sdb1 rw',
    ].join('\n');

    const net = parseLinuxMountFsType(mountinfo, '/mnt/My Models/Qwen4/model.gguf');
    expect(net.mount).toBe('/mnt/My Models');
    expect(net.fsType).toBe('nfs4');
    expect(isNetworkFsType(net.fsType)).toBe(true);

    const local = parseLinuxMountFsType(mountinfo, '/mnt/hdd/model.gguf');
    expect(local.mount).toBe('/mnt/hdd');
    expect(local.fsType).toBe('ext4');
    expect(isNetworkFsType(local.fsType)).toBe(false);
  });

  test('classifies rotational slaves as HDD and NVMe block devices as SSD', () => {
    expect(classifyLinuxRotational(['0', '1'], ['nvme0n1', 'sda'], { mount: '/mnt/lvm' })).toEqual({
      media: 'hdd',
      bus: 'nvme',
      mount: '/mnt/lvm',
    });
    expect(classifyLinuxRotational(['0'], ['nvme0n1'], { mount: '/', device: 'Samsung SSD 990 PRO' })).toEqual({
      media: 'ssd',
      bus: 'nvme',
      mount: '/',
      device: 'Samsung SSD 990 PRO',
    });
    expect(classifyLinuxRotational([''], ['nvme1n1'])).toEqual({
      media: 'ssd',
      bus: 'nvme',
    });
  });
});

describe('detectStorageForPath', () => {
  test('detects UNC network paths immediately on Windows', async () => {
    if (process.platform === 'win32') {
      const info = await detectStorageForPath('\\\\nas-server\\share\\models\\model.gguf');
      expect(info).toEqual({ media: 'network', bus: 'network', mount: '\\\\nas-server\\share' });
    }
    expect(await detectStorageForPath('')).toEqual({ media: 'unknown' });
  });

  test('supports test probe override and resets cleanly', async () => {
    setStorageProbeForTests(() => ({ media: 'hdd', bus: 'sata', mount: 'D:', device: 'MockHDD' }));
    expect(await detectStorageForPath('D:/models/test.gguf')).toEqual({
      media: 'hdd',
      bus: 'sata',
      mount: 'D:',
      device: 'MockHDD',
    });
    setStorageProbeForTests(null);
    expect(await detectStorageForPath('')).toEqual({ media: 'unknown' });
  });
});
