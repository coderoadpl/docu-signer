import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { clearTimeout, setTimeout as scheduleTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const FAILED_DIGEST_ANNOTATION = 'docu-signer.coderoad.pl/failed-app-digest';
export const DEPLOYMENT_PATH = '/apis/apps/v1/namespaces/docu-signer/deployments/docu-signer';
export const BACKUP_PATH = '/apis/batch/v1/namespaces/docu-signer/cronjobs/docu-signer-backup-gdrive';
const APP_REPOSITORY = 'coderoadpl/docu-signer';
const BACKUP_REPOSITORY = 'coderoadpl/docu-signer-backup';
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export function validateDigest(digest) {
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Invalid GHCR sha256 digest');
  }
  return digest;
}

export function requestHttps(url, options = {}, body, transport = httpsRequest, timeoutMs = 10_000) {
  let timeout;
  return new Promise((resolve, reject) => {
    const request = transport(url, options, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`HTTPS request failed (${response.statusCode})`));
          return;
        }
        resolve({ headers: response.headers, body: text });
      });
    });
    request.on('error', reject);
    timeout = scheduleTimeout(() => request.destroy(new Error('HTTPS request timed out')), timeoutMs);
    request.end(body);
  }).finally(() => clearTimeout(timeout));
}

export async function fetchGhcrDigest(repository, request = requestHttps) {
  const tokenResponse = await request(`https://ghcr.io/token?scope=repository:${repository}:pull`);
  const { token } = JSON.parse(tokenResponse.body);
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('GHCR token response is invalid');
  }
  const manifest = await request(`https://ghcr.io/v2/${repository}/manifests/main`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
  });
  return validateDigest(manifest.headers['docker-content-digest']);
}

export function createKubernetesClient({ host, port, token, ca, request = requestHttps }) {
  const hostname = host.includes(':') ? `[${host}]` : host;
  const baseUrl = `https://${hostname}:${port}`;
  return async (method, path, patch) => {
    const headers = { Authorization: `Bearer ${token}` };
    if (patch !== undefined) headers['Content-Type'] = 'application/strategic-merge-patch+json';
    const response = await request(`${baseUrl}${path}`, { method, headers, ca },
      patch === undefined ? undefined : JSON.stringify(patch));
    return JSON.parse(response.body);
  };
}

export function isDeploymentReady(deployment, generation) {
  const desiredReplicas = deployment.spec?.replicas ?? 1;
  const status = deployment.status;
  return Number.isInteger(generation) && generation > 0 &&
    status?.observedGeneration >= generation &&
    status.updatedReplicas === desiredReplicas &&
    status.readyReplicas === desiredReplicas &&
    status.availableReplicas === desiredReplicas;
}

export async function waitForRollout({ requestKubernetes, generation, now = Date.now,
  delay = sleep, timeoutMs = 180_000 }) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const deployment = await requestKubernetes('GET', DEPLOYMENT_PATH);
    if (isDeploymentReady(deployment, generation)) return;
    await delay(Math.min(3_000, Math.max(0, deadline - now())));
  }
  throw new Error('Deployment rollout timed out');
}

function deploymentPatch(image, failedDigest) {
  return {
    metadata: { annotations: { [FAILED_DIGEST_ANNOTATION]: failedDigest } },
    spec: { template: { spec: { containers: [{ name: 'app', image }] } } },
  };
}

function containerImage(containers, name) {
  const image = containers?.find((container) => container.name === name)?.image;
  if (typeof image !== 'string' || image.length === 0) {
    throw new Error(`Missing container image: ${name}`);
  }
  return image;
}

export async function reconcileDeployments({ requestKubernetes, resolveDigest = fetchGhcrDigest,
  log = console.log, now = Date.now, delay = sleep, timeoutMs = 180_000 }) {
  const appDigest = validateDigest(await resolveDigest(APP_REPOSITORY));
  const backupDigest = validateDigest(await resolveDigest(BACKUP_REPOSITORY));
  const deployment = await requestKubernetes('GET', DEPLOYMENT_PATH);
  const previousImage = containerImage(deployment.spec?.template?.spec?.containers, 'app');
  const appImage = `ghcr.io/${APP_REPOSITORY}@${appDigest}`;
  if (deployment.metadata?.annotations?.[FAILED_DIGEST_ANNOTATION] === appDigest) {
    log(`App digest ${appDigest} previously failed; skipping rollout`);
  } else if (previousImage !== appImage) {
    log(`Deploying app ${appDigest}`);
    try {
      const patched = await requestKubernetes('PATCH', DEPLOYMENT_PATH,
        deploymentPatch(appImage, null));
      const generation = patched.metadata?.generation;
      if (!Number.isInteger(generation) || generation < 1) {
        throw new Error('Deployment patch response has no valid generation');
      }
      await waitForRollout({ requestKubernetes, generation, now, delay, timeoutMs });
    } catch (error) {
      await requestKubernetes('PATCH', DEPLOYMENT_PATH, deploymentPatch(previousImage, appDigest));
      log(`App rollout failed; restored ${previousImage} and blocked ${appDigest}`);
      throw error;
    }
    log(`App rollout ready: ${appDigest}`);
  } else {
    log('App image is up to date');
  }
  const backup = await requestKubernetes('GET', BACKUP_PATH);
  const previousBackupImage = containerImage(
    backup.spec?.jobTemplate?.spec?.template?.spec?.containers, 'backup-gdrive');
  const backupImage = `ghcr.io/${BACKUP_REPOSITORY}@${backupDigest}`;
  if (previousBackupImage !== backupImage) {
    await requestKubernetes('PATCH', BACKUP_PATH, {
      spec: { jobTemplate: { spec: { template: { spec: {
        containers: [{ name: 'backup-gdrive', image: backupImage }],
      } } } } },
    });
    log(`Backup image updated: ${backupDigest}`);
  } else {
    log('Backup image is up to date');
  }
}

export async function main() {
  const serviceAccount = '/var/run/secrets/kubernetes.io/serviceaccount';
  const requestKubernetes = createKubernetesClient({
    host: process.env.KUBERNETES_SERVICE_HOST ?? 'kubernetes.default.svc',
    port: process.env.KUBERNETES_SERVICE_PORT ?? '443',
    token: readFileSync(`${serviceAccount}/token`, 'utf8').trim(),
    ca: readFileSync(`${serviceAccount}/ca.crt`),
  });
  await reconcileDeployments({ requestKubernetes });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Autodeploy failed: ${reason}`);
    process.exitCode = 1;
  });
}
