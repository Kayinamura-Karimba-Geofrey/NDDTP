import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

// Reads another service's /internal route over the private network, for services that list the
// peer under `calls` in services/manifest.json. A missing record is the caller's error; an
// unreachable peer is a temporary failure.
export async function lookup<T = Record<string, unknown>>(peer: string, path: string): Promise<T> {
  const base = process.env[peer.toUpperCase() + '_SERVICE_URL'];
  if (!base || !process.env.INTERNAL_SERVICE_KEY)
    throw new ServiceUnavailableException(peer + ' is not configured');
  let response: Response;
  try {
    response = await fetch(base.replace(/\/$/, '') + '/internal/' + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY },
    });
  } catch {
    throw new ServiceUnavailableException(peer + ' is unavailable; try again');
  }
  if (response.status === 404) throw new BadRequestException('Unknown ' + peer + ' record');
  if (!response.ok) throw new ServiceUnavailableException(peer + ' is unavailable; try again');
  const body = await response.json();
  return (body?.success ? body.data : body) as T;
}
