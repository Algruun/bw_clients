import { TestBed } from "@angular/core/testing";
import { mock, MockProxy } from "jest-mock-extended";
import { BehaviorSubject, of } from "rxjs";

import { Account, AccountService } from "@bitwarden/common/auth/abstractions/account.service";
import { AuthService } from "@bitwarden/common/auth/abstractions/auth.service";
import { AuthenticationStatus } from "@bitwarden/common/auth/enums/authentication-status";
import { LogService } from "@bitwarden/common/platform/abstractions/log.service";
import { UserId } from "@bitwarden/common/types/guid";
import { BiometricsService, BiometricsStatus } from "@bitwarden/key-management";
import { UnlockService } from "@bitwarden/unlock";

import { HeadlessUnlockService } from "./headless-unlock.service";

describe("HeadlessUnlockService", () => {
  const userId = "user-1" as UserId;

  let service: HeadlessUnlockService;
  let accountService: MockProxy<AccountService>;
  let authService: MockProxy<AuthService>;
  let biometricsService: MockProxy<BiometricsService>;
  let unlockService: MockProxy<UnlockService>;
  let logService: MockProxy<LogService>;

  let activeAccount$: BehaviorSubject<Account | null>;

  beforeEach(() => {
    accountService = mock<AccountService>();
    authService = mock<AuthService>();
    biometricsService = mock<BiometricsService>();
    unlockService = mock<UnlockService>();
    logService = mock<LogService>();

    activeAccount$ = new BehaviorSubject<Account | null>({
      id: userId,
      email: "user@example.com",
      emailVerified: true,
      name: "Test User",
    });
    accountService.activeAccount$ = activeAccount$.asObservable();
    authService.authStatusFor$.mockReturnValue(of(AuthenticationStatus.Locked));
    biometricsService.getBiometricsStatusForUser.mockResolvedValue(BiometricsStatus.Available);
    unlockService.unlockWithAutoUnlockKey.mockResolvedValue(false);
    unlockService.unlockWithBiometrics.mockResolvedValue(undefined);

    TestBed.configureTestingModule({
      providers: [
        HeadlessUnlockService,
        { provide: AccountService, useValue: accountService },
        { provide: AuthService, useValue: authService },
        { provide: BiometricsService, useValue: biometricsService },
        { provide: UnlockService, useValue: unlockService },
        { provide: LogService, useValue: logService },
      ],
    });

    service = TestBed.inject(HeadlessUnlockService);
  });

  describe("canUnlockHeadlessly", () => {
    it("returns false when no user is active", async () => {
      activeAccount$.next(null);

      await expect(service.canUnlockHeadlessly()).resolves.toBe(false);
    });

    it("returns true when already unlocked", async () => {
      authService.authStatusFor$.mockReturnValue(of(AuthenticationStatus.Unlocked));

      await expect(service.canUnlockHeadlessly(userId)).resolves.toBe(true);
      expect(biometricsService.getBiometricsStatusForUser).not.toHaveBeenCalled();
    });

    it("returns false when logged out", async () => {
      authService.authStatusFor$.mockReturnValue(of(AuthenticationStatus.LoggedOut));

      await expect(service.canUnlockHeadlessly(userId)).resolves.toBe(false);
      expect(biometricsService.getBiometricsStatusForUser).not.toHaveBeenCalled();
    });

    it("returns true when locked and biometrics are available", async () => {
      biometricsService.getBiometricsStatusForUser.mockResolvedValue(BiometricsStatus.Available);

      await expect(service.canUnlockHeadlessly(userId)).resolves.toBe(true);
    });

    it("returns false when locked and biometrics are unavailable", async () => {
      biometricsService.getBiometricsStatusForUser.mockResolvedValue(
        BiometricsStatus.NotEnabledLocally,
      );

      await expect(service.canUnlockHeadlessly(userId)).resolves.toBe(false);
    });
  });

  describe("unlockHeadlessly", () => {
    it("returns false when no user is active", async () => {
      activeAccount$.next(null);

      await expect(service.unlockHeadlessly()).resolves.toBe(false);
      expect(unlockService.unlockWithAutoUnlockKey).not.toHaveBeenCalled();
      expect(unlockService.unlockWithBiometrics).not.toHaveBeenCalled();
    });

    it("returns true immediately when already unlocked", async () => {
      authService.authStatusFor$.mockReturnValue(of(AuthenticationStatus.Unlocked));

      await expect(service.unlockHeadlessly(userId)).resolves.toBe(true);
      expect(unlockService.unlockWithAutoUnlockKey).not.toHaveBeenCalled();
      expect(unlockService.unlockWithBiometrics).not.toHaveBeenCalled();
    });

    it("returns false when logged out", async () => {
      authService.authStatusFor$.mockReturnValue(of(AuthenticationStatus.LoggedOut));

      await expect(service.unlockHeadlessly(userId)).resolves.toBe(false);
      expect(unlockService.unlockWithAutoUnlockKey).not.toHaveBeenCalled();
      expect(unlockService.unlockWithBiometrics).not.toHaveBeenCalled();
    });

    it("unlocks via auto-unlock key when available without prompting biometrics", async () => {
      unlockService.unlockWithAutoUnlockKey.mockResolvedValue(true);

      await expect(service.unlockHeadlessly(userId)).resolves.toBe(true);
      expect(unlockService.unlockWithAutoUnlockKey).toHaveBeenCalledWith(userId);
      expect(biometricsService.getBiometricsStatusForUser).not.toHaveBeenCalled();
      expect(unlockService.unlockWithBiometrics).not.toHaveBeenCalled();
    });

    it("falls back to biometrics when auto-unlock key is unavailable", async () => {
      unlockService.unlockWithAutoUnlockKey.mockResolvedValue(false);
      biometricsService.getBiometricsStatusForUser.mockResolvedValue(BiometricsStatus.Available);

      await expect(service.unlockHeadlessly(userId)).resolves.toBe(true);
      expect(unlockService.unlockWithBiometrics).toHaveBeenCalledWith(userId);
    });

    it("returns false when biometrics are not available", async () => {
      biometricsService.getBiometricsStatusForUser.mockResolvedValue(BiometricsStatus.UnlockNeeded);

      await expect(service.unlockHeadlessly(userId)).resolves.toBe(false);
      expect(unlockService.unlockWithBiometrics).not.toHaveBeenCalled();
    });

    it("returns false when biometric unlock fails or is cancelled", async () => {
      unlockService.unlockWithBiometrics.mockRejectedValue(new Error("User cancelled"));

      await expect(service.unlockHeadlessly(userId)).resolves.toBe(false);
    });

    it("deduplicates concurrent headless unlock attempts for the same user", async () => {
      let resolveUnlock!: () => void;
      unlockService.unlockWithBiometrics.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveUnlock = resolve;
        }),
      );

      const first = service.unlockHeadlessly(userId);
      const second = service.unlockHeadlessly(userId);

      // Flush microtasks so unlockWithBiometrics is invoked
      await new Promise((resolve) => setTimeout(resolve));
      resolveUnlock();

      await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
      expect(unlockService.unlockWithBiometrics).toHaveBeenCalledTimes(1);
    });

    it("resolves active account when userId is omitted", async () => {
      await expect(service.unlockHeadlessly()).resolves.toBe(true);
      expect(unlockService.unlockWithBiometrics).toHaveBeenCalledWith(userId);
    });
  });
});
