/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import LogsTab from '@/app/dashboard/instances/[id]/console/tabs/LogsTab';
import '@testing-library/jest-dom';

describe('LogsTab Component', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.resetAllMocks();
  });

  it('renders gateway logs from the console logs endpoint', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { logs: 'gateway booted', source: 'journal' } }),
      })
    ) as jest.Mock;

    await act(async () => {
      render(<LogsTab instanceId="test-inst-123" />);
    });

    expect(await screen.findByText('gateway booted')).toBeInTheDocument();
    expect(screen.getByText(/source: journal/i)).toBeInTheDocument();
  });

  it('degrades to the unavailable state when the poll fails instead of throwing (Safari "Load failed")', async () => {
    global.fetch = jest.fn(() => Promise.reject(new TypeError('Load failed'))) as jest.Mock;

    await act(async () => {
      render(<LogsTab instanceId="test-inst-123" />);
    });

    expect(await screen.findByText(/unable to reach the gateway log stream/i)).toBeInTheDocument();
    expect(screen.getByText(/source: unavailable/i)).toBeInTheDocument();
  });

  it('keeps existing logs when a later poll returns a non-JSON body (Safari DOMException)', async () => {
    let calls = 0;
    global.fetch = jest.fn(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ success: true, data: { logs: 'gateway booted', source: 'journal' } }),
        });
      }
      return Promise.resolve({
        ok: false,
        json: () => Promise.reject(new DOMException('The string did not match the expected pattern.', 'SyntaxError')),
      });
    }) as jest.Mock;

    await act(async () => {
      render(<LogsTab instanceId="test-inst-123" />);
    });

    expect(await screen.findByText('gateway booted')).toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(10000);
    });

    expect(screen.getByText('gateway booted')).toBeInTheDocument();
    expect(screen.getByText(/source: unavailable/i)).toBeInTheDocument();
  });

  it('preserves prior logs on !data.success, shows inline error with Retry, and recovers on Retry', async () => {
    let calls = 0;
    global.fetch = jest.fn(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ success: true, data: { logs: 'line 1\nline 2', source: 'journal' } }),
        });
      }
      if (calls === 2) {
        return Promise.resolve({
          ok: false,
          json: () => Promise.resolve({ success: false, error: 'SSH timeout' }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { logs: 'line 1\nline 2\nline 3', source: 'journal' } }),
      });
    }) as jest.Mock;

    await act(async () => {
      render(<LogsTab instanceId="test-inst-123" />);
    });
    expect(screen.getByText(/line 1/)).toBeInTheDocument();
    expect(screen.queryByTestId('logs-refresh-spinner')).not.toBeInTheDocument();

    await act(async () => {
      jest.advanceTimersByTime(10000);
    });

    expect(screen.getByText(/line 1/)).toBeInTheDocument();
    const banner = screen.getByTestId('logs-poll-error');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('Error finding logs: SSH timeout');

    await act(async () => {
      fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    });

    expect(screen.queryByTestId('logs-poll-error')).not.toBeInTheDocument();
    expect(screen.getByText(/line 3/)).toBeInTheDocument();
    expect(screen.getByText(/source: journal/i)).toBeInTheDocument();
  });

  it('only renders the refresh spinner while a log fetch is in flight', async () => {
    let resolveFetch!: (value: unknown) => void;
    global.fetch = jest.fn(() => new Promise((resolve) => { resolveFetch = resolve; })) as jest.Mock;

    render(<LogsTab instanceId="test-inst-123" />);
    expect(screen.getByTestId('logs-refresh-spinner')).toBeInTheDocument();

    await act(async () => {
      resolveFetch({
        ok: true,
        json: () => Promise.resolve({ success: true, data: { logs: 'ready', source: 'journal' } }),
      });
    });

    expect(screen.queryByTestId('logs-refresh-spinner')).not.toBeInTheDocument();
  });
});
