/** @jest-environment jsdom */
// ⌘K lists the agents added to the owner's computers, each right after its
// computer. The sidebar doesn't list them, so ⌘K reads that list when opened.

import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { DashboardResourceSwitcher } from '../DashboardResourceSwitcher';
import type { DashboardResource } from '../dashboard-resources';
import { recordVisit } from '@/lib/workspace/recents';
import { resetResourceInventory } from '@/lib/workspace/resource-inventory';


const COMPUTER_ID = '11111111-1111-4111-8111-111111111111';
const computer: DashboardResource = { uid: `x-${COMPUTER_ID}`, id: COMPUTER_ID, source: 'hivra', kind: 'computer', name: 'MY_UBUNTU_DESKTOP',
  description: 'Ubuntu Desktop', status: 'running', href: `/dashboard/agent/${COMPUTER_ID}?tab=desktop` };
const other: DashboardResource = { uid: 'x-lab', id: 'lab', source: 'hivra', kind: 'computer', name: 'Z_LAB', description: 'Ubuntu Desktop',
  status: 'running', href: '/dashboard/agent/lab?tab=desktop' };
const agent: DashboardResource = { uid: 'x-codex', id: 'codex', source: 'hivra', kind: 'agent', name: 'CODEX_AGENT', description: 'Codex',
  status: 'running', href: '/dashboard/agent/codex?tab=chat' };

const originalFetch = global.fetch;
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value() { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value() { this.removeAttribute('open'); } });
});
afterAll(() => { global.fetch = originalFetch; });
beforeEach(() => {
  window.localStorage.clear();
  resetResourceInventory();
  global.fetch = jest.fn(async (url: RequestInfo | URL) => {
    expect(String(url)).toBe('/api/hivra/attached-agents?summary=1');
    return { ok: true, status: 200, json: async () => ({ success: true, data: { enabled: true, agents: [
      { id: '77777777-7777-4777-8777-777777777777', phase: 'attached', agentName: 'Codex', computerId: COMPUTER_ID, computerName: 'MY_UBUNTU_DESKTOP', computerStatus: 'running' },
    ] } }) } as Response;
  }) as jest.Mock;
});

it('lists an agent added to a computer right after that computer, opening its Chat', async () => {
  const onSelect = jest.fn();
  render(<DashboardResourceSwitcher resources={[agent, computer, other]} loading={false} errors={{ hermes: null, hivra: null }}
    onSelect={onSelect} onClose={jest.fn()} onRefresh={jest.fn()} />);

  const list = screen.getByRole('listbox', { name: 'Agents and computers' });
  await waitFor(() => expect(within(list).getByRole('option', { name: /Codex on MY_UBUNTU_DESKTOP/ })).toBeInTheDocument());
  const names = within(list).getAllByRole('option').map((option) => option.textContent ?? '');
  const desk = names.findIndex((name) => name.includes('MY_UBUNTU_DESKTOP') && !name.includes('Codex on'));
  expect(names[desk + 1]).toMatch(/Codex on MY_UBUNTU_DESKTOP/);
  expect(names.findIndex((name) => name.includes('Z_LAB'))).toBeGreaterThan(desk + 1);
  expect(global.fetch).toHaveBeenCalledTimes(1);

  within(list).getByRole('option', { name: /Codex on MY_UBUNTU_DESKTOP/ }).click();
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
    uid: 'a-77777777-7777-4777-8777-777777777777', href: `/dashboard/agent/${COMPUTER_ID}?tab=chat`,
  }));
});

it('shows landing-surface scent on Recent items and triggers onPrefetch on hover and focus', () => {
  recordVisit(computer.uid, 'desktop', { now: 1_000 });
  recordVisit(agent.uid, 'box', { now: 2_000 });
  const onPrefetch = jest.fn();
  render(<DashboardResourceSwitcher resources={[agent, computer, other]} loading={false} errors={{ hermes: null, hivra: null }}
    onSelect={jest.fn()} onPrefetch={onPrefetch} onClose={jest.fn()} onRefresh={jest.fn()} />);

  const recentGroup = screen.getByRole('group', { name: 'Recent' });
  const [recentAgent, recentComputer] = within(recentGroup).getAllByRole('option');
  expect(recentAgent).toHaveTextContent('Computer › Terminal');
  expect(recentComputer).toHaveTextContent('Desktop');

  fireEvent.mouseEnter(recentAgent);
  fireEvent.focus(recentComputer);
  expect(onPrefetch).toHaveBeenCalledWith(agent);
  expect(onPrefetch).toHaveBeenCalledWith(computer);
});
