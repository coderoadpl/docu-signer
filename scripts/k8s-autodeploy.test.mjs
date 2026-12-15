import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  BACKUP_PATH, DEPLOYMENT_PATH, FAILED_DIGEST_ANNOTATION,
  createKubernetesClient, fetchGhcrDigest, isDeploymentReady,
  reconcileDeployments, requestHttps,
} from '../deploy/k8s/overlays/backoffice-1/autodeploy.mjs';

const oldDigest = `sha256:${'a'.repeat(64)}`;
const newDigest = `sha256:${'b'.repeat(64)}`;
const backupDigest = `sha256:${'c'.repeat(64)}`;
const oldImage = `ghcr.io/coderoadpl/docu-signer@${oldDigest}`;
const newImage = `ghcr.io/coderoadpl/docu-signer@${newDigest}`;
const backupImage = `ghcr.io/coderoadpl/docu-signer-backup@${backupDigest}`;

function deployment(image = oldImage, failedDigest, status = {}) {
  return {
    metadata: { generation: 2, annotations: { [FAILED_DIGEST_ANNOTATION]: failedDigest } },
    spec: { replicas: 1, template: { spec: { containers: [{ name: 'sidecar', image: 'untouched' },
      { name: 'app', image }] } } },
    status,
  };
}

function backup(image = backupImage) {
  return { spec: { jobTemplate: { spec: { template: { spec: {
    containers: [{ name: 'backup-gdrive', image }],
  } } } } } };
}

function harness({ app = deployment(), backupJob = backup(), rollout = [],
  appDigest = oldDigest, resolvedBackupDigest = backupDigest, timeoutMs = 180_000 } = {}) {
  let time = 0;
  const requestKubernetes = vi.fn(async (method, path, patch) => {
    if (method === 'PATCH') return { metadata: { generation: 3 }, patch };
    if (path === BACKUP_PATH) return backupJob;
    if (path === DEPLOYMENT_PATH) {
      if (requestKubernetes.mock.calls.filter(([verb, target]) =>
        verb === 'GET' && target === DEPLOYMENT_PATH).length === 1) return app;
      const next = rollout.shift();
      if (next instanceof Error) throw next;
      return next ?? deployment(newImage);
    }
    throw new Error('Unexpected request');
  });
  const log = vi.fn();
  const delay = vi.fn(async (ms) => { time += ms; });
  return {
    requestKubernetes, log, delay,
    run: () => reconcileDeployments({ requestKubernetes, log, delay,
      now: () => time, timeoutMs,
      resolveDigest: async (repository) => repository.endsWith('-backup')
        ? resolvedBackupDigest : appDigest }),
    patches: () => requestKubernetes.mock.calls.filter(([method]) => method === 'PATCH'),
  };
}

const readyStatus = { observedGeneration: 3, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 };

describe('reconcileDeployments', () => {
  it('does not patch up-to-date app and backup images', async () => {
    const test = harness();
    await test.run();
    expect(test.patches()).toEqual([]);
  });

  it('patches only the named app container and clears the failed annotation before awaiting readiness', async () => {
    const test = harness({ appDigest: newDigest, rollout: [
      deployment(newImage, undefined, { ...readyStatus, observedGeneration: 2 }),
      deployment(newImage, undefined, { ...readyStatus, updatedReplicas: 0 }),
      deployment(newImage, undefined, { ...readyStatus, readyReplicas: 0 }),
      deployment(newImage, undefined, { ...readyStatus, availableReplicas: 0 }),
      deployment(newImage, undefined, readyStatus),
    ] });
    await test.run();
    expect(test.patches()).toEqual([['PATCH', DEPLOYMENT_PATH, {
      metadata: { annotations: { [FAILED_DIGEST_ANNOTATION]: null } },
      spec: { template: { spec: { containers: [{ name: 'app', image: newImage }] } } },
    }]]);
    expect(test.delay.mock.calls).toEqual([[3000], [3000], [3000], [3000]]);
  });

  it('updates only the backup container image', async () => {
    const test = harness({ backupJob: backup('ghcr.io/coderoadpl/docu-signer-backup:main') });
    await test.run();
    expect(test.patches()).toEqual([['PATCH', BACKUP_PATH, {
      spec: { jobTemplate: { spec: { template: { spec: {
        containers: [{ name: 'backup-gdrive', image: backupImage }],
      } } } } },
    }]]);
  });

  it('rolls back and records the failed digest when rollout times out', async () => {
    const test = harness({ appDigest: newDigest, timeoutMs: 6000 });
    await expect(test.run()).rejects.toThrow('Deployment rollout timed out');
    expect(test.patches()).toHaveLength(2);
    expect(test.patches()[1]).toEqual(['PATCH', DEPLOYMENT_PATH, {
      metadata: { annotations: { [FAILED_DIGEST_ANNOTATION]: newDigest } },
      spec: { template: { spec: { containers: [{ name: 'app', image: oldImage }] } } },
    }]);
    expect(test.requestKubernetes.mock.calls.some(([, path]) => path === BACKUP_PATH)).toBe(false);
  });

  it('rolls back on an API error while polling', async () => {
    const test = harness({ appDigest: newDigest, rollout: [new Error('API unavailable')] });
    await expect(test.run()).rejects.toThrow('API unavailable');
    expect(test.patches()[1][2].metadata.annotations[FAILED_DIGEST_ANNOTATION]).toBe(newDigest);
    expect(test.patches()[1][2].spec.template.spec.containers).toEqual([{ name: 'app', image: oldImage }]);
  });

  it('rolls back even if the image patch response was lost', async () => {
    const test = harness({ appDigest: newDigest });
    const normalRequest = test.requestKubernetes.getMockImplementation();
    test.requestKubernetes.mockImplementationOnce(normalRequest)
      .mockRejectedValueOnce(new Error('Connection reset'));
    await expect(test.run()).rejects.toThrow('Connection reset');
    expect(test.patches()[1][2].metadata.annotations[FAILED_DIGEST_ANNOTATION]).toBe(newDigest);
  });

  it('skips a previously failed digest without flapping, but can still update backup', async () => {
    const test = harness({ app: deployment(oldImage, newDigest), appDigest: newDigest,
      backupJob: backup('previous-backup') });
    await test.run();
    expect(test.patches()).toHaveLength(1);
    expect(test.patches()[0][1]).toBe(BACKUP_PATH);
    expect(test.log).toHaveBeenCalledWith(expect.stringContaining('previously failed'));
  });

  it('allows a newer digest after a different digest failed', async () => {
    const test = harness({ app: deployment(oldImage, oldDigest), appDigest: newDigest,
      rollout: [deployment(newImage, undefined, readyStatus)] });
    await test.run();
    expect(test.patches()).toHaveLength(1);
  });

  it.each(['invalid', 'sha512:abcd', `sha256:${'A'.repeat(64)}`, undefined])(
    'rejects invalid app digest %s before touching Kubernetes', async (digest) => {
      const requestKubernetes = vi.fn();
      await expect(reconcileDeployments({ requestKubernetes, resolveDigest: async () => digest }))
        .rejects.toThrow('Invalid GHCR sha256 digest');
      expect(requestKubernetes).not.toHaveBeenCalled();
    });

  it('validates the backup digest before changing the app', async () => {
    const test = harness({ appDigest: newDigest, resolvedBackupDigest: 'not-a-digest' });
    await expect(test.run()).rejects.toThrow('Invalid GHCR sha256 digest');
    expect(test.requestKubernetes).not.toHaveBeenCalled();
  });

  it('rejects a missing app container without patching', async () => {
    const test = harness({ app: { spec: {} } });
    await expect(test.run()).rejects.toThrow('Missing container image: app');
    expect(test.patches()).toEqual([]);
  });

  it('rolls back if the patch response lacks a valid generation', async () => {
    const test = harness({ appDigest: newDigest });
    const normalRequest = test.requestKubernetes.getMockImplementation();
    test.requestKubernetes.mockImplementationOnce(normalRequest).mockResolvedValueOnce({});
    await expect(test.run()).rejects.toThrow('no valid generation');
    expect(test.patches()).toHaveLength(2);
  });
});

describe('isDeploymentReady', () => {
  it('defaults to one replica and accepts a newer observed generation', () => {
    expect(isDeploymentReady({ spec: {}, status: { ...readyStatus, observedGeneration: 4 } }, 3)).toBe(true);
  });

  it('requires every desired replica, not just one ready pod', () => {
    expect(isDeploymentReady({ spec: { replicas: 2 }, status: readyStatus }, 3)).toBe(false);
    expect(isDeploymentReady({ spec: { replicas: 2 }, status: { observedGeneration: 3,
      updatedReplicas: 2, readyReplicas: 2, availableReplicas: 2 } }, 3)).toBe(true);
  });

  it('does not accept absent status or an invalid generation', () => {
    expect(isDeploymentReady({ spec: {} }, 3)).toBe(false);
    expect(isDeploymentReady({ spec: {}, status: readyStatus }, undefined)).toBe(false);
  });
});

describe('fetchGhcrDigest', () => {
  it('uses anonymous pull authentication and HEAD with all supported manifest formats', async () => {
    const request = vi.fn().mockResolvedValueOnce({ body: JSON.stringify({ token: 'test-token' }) })
      .mockResolvedValueOnce({ headers: { 'docker-content-digest': newDigest } });
    await expect(fetchGhcrDigest('coderoadpl/docu-signer', request)).resolves.toBe(newDigest);
    expect(request.mock.calls[0]).toEqual(['https://ghcr.io/token?scope=repository:coderoadpl/docu-signer:pull']);
    expect(request.mock.calls[1]).toEqual(['https://ghcr.io/v2/coderoadpl/docu-signer/manifests/main', {
      method: 'HEAD', headers: { Authorization: 'Bearer test-token',
        Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' },
    }]);
  });

  it.each([undefined, 'sha256:abc', `sha256:${'F'.repeat(64)}`, ['duplicate']])(
    'rejects an invalid manifest digest %s', async (digest) => {
      const request = vi.fn().mockResolvedValueOnce({ body: '{"token":"test-token"}' })
        .mockResolvedValueOnce({ headers: { 'docker-content-digest': digest } });
      await expect(fetchGhcrDigest('coderoadpl/docu-signer', request)).rejects.toThrow('Invalid GHCR');
    });

  it.each(['{}', '{"token":""}', 'malformed'])('rejects an invalid token response %s', async (body) => {
    const request = vi.fn().mockResolvedValueOnce({ body });
    await expect(fetchGhcrDigest('coderoadpl/docu-signer', request)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('createKubernetesClient', () => {
  it('uses the service account CA, bearer token and strategic-merge patch content type', async () => {
    const request = vi.fn().mockResolvedValue({ body: '{"metadata":{"generation":3}}' });
    const client = createKubernetesClient({ host: '10.43.0.1', port: '443', token: 'test-token',
      ca: 'test-ca', request });
    await client('GET', DEPLOYMENT_PATH);
    await client('PATCH', DEPLOYMENT_PATH, { spec: {} });
    expect(request.mock.calls).toEqual([
      [`https://10.43.0.1:443${DEPLOYMENT_PATH}`, { method: 'GET',
        headers: { Authorization: 'Bearer test-token' }, ca: 'test-ca' }, undefined],
      [`https://10.43.0.1:443${DEPLOYMENT_PATH}`, { method: 'PATCH',
        headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/strategic-merge-patch+json' },
        ca: 'test-ca' }, '{"spec":{}}'],
    ]);
  });

  it('supports an IPv6 service host', async () => {
    const request = vi.fn().mockResolvedValue({ body: '{}' });
    const client = createKubernetesClient({ host: '::1', port: '443', token: 'test-token', ca: 'ca', request });
    await client('GET', DEPLOYMENT_PATH);
    expect(request.mock.calls[0][0]).toBe(`https://[::1]:443${DEPLOYMENT_PATH}`);
  });
});

describe('requestHttps', () => {
  function transportFor(statusCode, body) {
    const request = new EventEmitter();
    request.destroy = vi.fn((error) => request.emit('error', error));
    request.end = vi.fn(() => {
      const response = Readable.from([body]);
      response.statusCode = statusCode;
      response.headers = { 'docker-content-digest': newDigest };
      transport.mock.calls[0][2](response);
    });
    const transport = vi.fn(() => request);
    return { request, transport };
  }

  it('collects a successful response', async () => {
    const { transport } = transportFor(200, '{}');
    await expect(requestHttps('https://example.test', {}, undefined, transport)).resolves.toEqual({
      body: '{}', headers: { 'docker-content-digest': newDigest },
    });
  });

  it('rejects non-success responses without exposing response bodies', async () => {
    const { transport } = transportFor(403, 'sensitive body');
    await expect(requestHttps('https://example.test', {}, undefined, transport))
      .rejects.toThrow('HTTPS request failed (403)');
  });

  it('destroys a request that never connects and rejects after the total request deadline', async () => {
    const { request, transport } = transportFor(200, '{}');
    request.end.mockImplementation(() => {});
    await expect(requestHttps('https://example.test', {}, undefined, transport, 1))
      .rejects.toThrow('HTTPS request timed out');
    expect(request.destroy).toHaveBeenCalled();
  });
});
