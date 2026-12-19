import { ArgumentsHost, UnauthorizedException } from '@nestjs/common';
import { GlobalExceptionFilter } from '../../src/filters/global-exception.filter';
import { MfaRequiredException } from '../../src/common/exceptions/auth.exceptions';
import { TokenService } from '../../src/modules/tokens/token.service';

it('returns the MFA challenge only for an explicit challenge exception', () => {
  const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const host = {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({ headers: {} }) }),
  } as unknown as ArgumentsHost;
  const filter = new GlobalExceptionFilter();
  filter.catch(new MfaRequiredException('challenge'), host);
  expect(response.json).toHaveBeenCalledWith(
    expect.objectContaining({ mfaToken: 'challenge', error: 'MfaRequired' }),
  );
  filter.catch(new UnauthorizedException({ mfaToken: 'hidden' }), host);
  expect(response.json.mock.calls[1][0]).not.toHaveProperty('mfaToken');
});

it('refresh checks session state and replaces prior permissions', async () => {
  const session = {
    mfaVerified: true,
    status: 'REVOKED',
    credentialId: 'c',
    expiresAt: new Date(Date.now() + 60000),
  };
  const credential = { status: 'ACTIVE', userId: 'u' };
  const service = Object.assign(Object.create(TokenService.prototype), {
    jwtService: {
      verify: () => ({ type: 'refresh', sessionId: 's', sub: 'u', permissions: ['*'] }),
    },
    configService: { get: () => undefined },
    passwordService: { hashToken: () => '' },
    refreshTokenRepository: {
      findByTokenHash: () => ({ ...session, sessionId: 's', credential }),
      consume: jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    },
    sessionRepository: { findById: () => session },
    authorizationLookup: {
      getEffectivePermissions: () => ({ roles: ['EMPLOYEE'], permissions: [] }),
    },
    generateTokenPair: jest.fn(),
    eventPublisher: { publishTokenRefreshed: jest.fn() },
  });
  await expect(service.refreshTokens('token')).rejects.toThrow();
  session.status = 'ACTIVE';
  await service.refreshTokens('token');
  await expect(service.refreshTokens('token')).rejects.toThrow();
  expect(service.generateTokenPair).toHaveBeenCalledTimes(1);
  expect(service.generateTokenPair).toHaveBeenCalledWith(
    credential,
    's',
    ['EMPLOYEE'],
    [],
    undefined,
  );
});
