import { describe, expect, it } from 'vitest';
import { loadSettings, pageSettings } from '../../../../packages/shared/config/settings.mjs';
import {
  chainName,
  NETWORK,
  NETWORK_KEY,
  OFFERED_NETWORKS,
  saveNetworkKey,
  selectedNetworkKey,
  withNetwork,
} from '@/lib/config';

const page = pageSettings(loadSettings({ ignoreLocal: true, env: {} }));
const stored = (value: string | null) => ({
  getItem: (key: string) => (key === NETWORK_KEY ? value : null),
});

describe("the page's network", () => {
  it("is the user's pick when it is offered, else ethps.toml network.name", () => {
    expect(selectedNetworkKey(stored('ethereum'), page)).toBe('ethereum');
    expect(selectedNetworkKey(stored(null), page)).toBe('sepolia');
    expect(selectedNetworkKey(null, page)).toBe('sepolia');
    // Storage is not trusted: an unknown key, or the local chain while ethps.toml does not run it, is "not picked".
    for (const bad of ['mainnet', 'anvil', ' ethereum', 'ETHEREUM', ''])
      expect(selectedNetworkKey(stored(bad), page), bad).toBe('sepolia');
    expect(selectedNetworkKey(stored('anvil'), { ...page, 'network.name': 'anvil' })).toBe('anvil');
    const throwing = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(selectedNetworkKey(throwing, page)).toBe('sepolia');
  });

  it('saves only an offered network, and says when the browser blocks it', () => {
    const values = new Map<string, string>();
    const storage = { setItem: (k: string, v: string) => void values.set(k, v) };
    expect(saveNetworkKey(storage, 'ethereum')).toBe(true);
    expect(values.get(NETWORK_KEY)).toBe('ethereum');
    expect(saveNetworkKey(storage, 'anvil')).toBe(false);
    expect(saveNetworkKey(storage, 'mainnet')).toBe(false);
    expect(saveNetworkKey(null, 'ethereum')).toBe(false);
    expect(
      saveNetworkKey(
        {
          setItem: () => {
            throw new Error('full');
          },
        },
        'ethereum',
      ),
    ).toBe(false);
    expect(values.get(NETWORK_KEY)).toBe('ethereum');
  });

  it('offers Sepolia and Ethereum here (ethps.toml runs no local chain)', () => {
    expect(OFFERED_NETWORKS.map((n) => n.key)).toEqual(['sepolia', 'ethereum']);
    expect(NETWORK.key).toBe('sepolia');
  });

  it('names its network in chat server addresses, and names chains for the cards', () => {
    expect(withNetwork('http://127.0.0.1:8000/chat')).toBe(
      'http://127.0.0.1:8000/chat?network=sepolia',
    );
    expect(withNetwork(new URL('/explorer', 'http://127.0.0.1:8000/'))).toBe(
      'http://127.0.0.1:8000/explorer?network=sepolia',
    );
    expect([chainName(11155111), chainName(1), chainName(10)]).toEqual([
      'Sepolia',
      'Ethereum',
      'chain 10',
    ]);
  });
});
