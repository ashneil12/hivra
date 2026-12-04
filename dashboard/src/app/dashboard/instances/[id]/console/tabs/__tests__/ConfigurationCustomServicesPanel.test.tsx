/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { ConfigurationCustomServicesPanel } from '../ConfigurationCustomServicesPanel';

describe('ConfigurationCustomServicesPanel', () => {
  afterEach(() => {
    jest.resetAllMocks();
  });

  it('creates a custom service and displays the one-time scoped bearer token', async () => {
    const newToken = 'hsvc_' + 'a'.repeat(64);
    global.fetch = jest.fn((url, init) => {
      if (init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                service: {
                  id: 'svc-1',
                  slug: 'task-sync',
                  name: 'Task Sync',
                  port: 8100,
                  startCommand: 'uv run uvicorn app:app --host 0.0.0.0 --port 8100',
                  workingDir: '/workspace/task-sync',
                  enabled: true,
                  tokenPrefix: newToken.slice(0, 12),
                  endpointUrl: 'https://mybox.hermesos.cloud/services/task-sync',
                  createdAt: '2026-12-04T00:00:00Z',
                  updatedAt: '2026-12-04T00:00:00Z',
                },
                authToken: newToken,
                endpointUrl: 'https://mybox.hermesos.cloud/services/task-sync',
                supervisorUpgraded: false,
              },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              eligible: true,
              gatewayBaseUrl: 'https://mybox.hermesos.cloud',
              maxServices: 5,
              services: [],
            },
          }),
      });
    }) as jest.Mock;

    render(<ConfigurationCustomServicesPanel instanceId="inst-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /add service/i }));
    fireEvent.change(screen.getByPlaceholderText('Task Sync'), { target: { value: 'Task Sync' } });
    fireEvent.click(screen.getByRole('button', { name: /create & expose service/i }));

    expect(await screen.findByTestId('custom-service-token-reveal')).toHaveTextContent(newToken);
    expect(screen.getByTestId('custom-service-item-task-sync')).toBeInTheDocument();

    // Switch snippet tab to Swift (macOS) and verify URLSession snippet renders with token
    fireEvent.click(screen.getByRole('button', { name: /swift \(macos\)/i }));
    expect(screen.getByTestId('custom-service-token-reveal')).toHaveTextContent('URLSession.shared.data');
  });

  it('supports inline editing and 1-click restart on an existing supervised service', async () => {
    const existing = {
      id: 'svc-1',
      slug: 'task-sync',
      name: 'Task Sync',
      port: 8100,
      startCommand: 'python3 server.py',
      workingDir: '/workspace/services/task-sync',
      enabled: true,
      tokenPrefix: 'hsvc_aaaaaaa',
      endpointUrl: 'https://mybox.hermesos.cloud/services/task-sync',
      createdAt: '2026-12-04T00:00:00Z',
      updatedAt: '2026-12-04T00:00:00Z',
    };
    global.fetch = jest.fn((_url, init) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body || '{}'));
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                service: { ...existing, ...(body.name ? { name: body.name } : {}) },
                restarted: Boolean(body.restart),
                supervisorUpgraded: false,
              },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              eligible: true,
              gatewayBaseUrl: 'https://mybox.hermesos.cloud',
              maxServices: 5,
              services: [existing],
            },
          }),
      });
    }) as jest.Mock;

    render(<ConfigurationCustomServicesPanel instanceId="inst-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /^restart$/i }));
    expect(await screen.findByText(/restart requested for task sync/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    expect(screen.getByTestId('custom-service-edit-form-task-sync')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    expect(await screen.findByText(/your existing service token stays valid/i)).toBeInTheDocument();
  });

  it('shows Pro plan gate when user is not eligible', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            success: true,
            data: {
              eligible: false,
              eligibilityReason: 'tier_below_pro',
              gatewayBaseUrl: 'https://mybox.hermesos.cloud',
              maxServices: 5,
              services: [],
            },
          }),
      }),
    ) as jest.Mock;

    render(<ConfigurationCustomServicesPanel instanceId="inst-1" />);

    expect(await screen.findByText(/included with/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add service/i })).not.toBeInTheDocument();
  });
});
