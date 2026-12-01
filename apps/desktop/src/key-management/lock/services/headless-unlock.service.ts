import { inject, Injectable } from "@angular/core";
import { firstValueFrom } from "rxjs";

import { AccountService } from "@bitwarden/common/auth/abstractions/account.service";
import { AuthService } from "@bitwarden/common/auth/abstractions/auth.service";
import { AuthenticationStatus } from "@bitwarden/common/auth/enums/authentication-status";
import { LogService } from "@bitwarden/common/platform/abstractions/log.service";
import { UserId } from "@bitwarden/common/types/guid";
import { BiometricsService, BiometricsStatus } from "@bitwarden/key-management";
import { UnlockService } from "@bitwarden/unlock";

/**
 * Unlocks a user's vault without showing or focusing the desktop application window,
 * using unlock methods that do not require the desktop UI (auto-unlock key or native
 * OS biometrics such as Touch ID, Windows Hello, or Polkit).
 */
@Injectable({
  providedIn: "root",
})
export class HeadlessUnlockService {
  private readonly accountService = inject(AccountService);
  private readonly authService = inject(AuthService);
  private readonly biometricsService = inject(BiometricsService);
  private readonly unlockService = inject(UnlockService);
  private readonly logService = inject(LogService);

  private readonly inFlightUnlocks = new Map<UserId, Promise<boolean>>();

  /**
   * Returns whether the given user (or the active account) can currently be unlocked
   * without opening the desktop app window.
   */
  async canUnlockHeadlessly(userId?: UserId): Promise<boolean> {
    const targetUserId = await this.resolveUserId(userId);
    if (targetUserId == null) {
      return false;
    }

    const status = await firstValueFrom(this.authService.authStatusFor$(targetUserId));
    if (status === AuthenticationStatus.Unlocked) {
      return true;
    }
    if (status === AuthenticationStatus.LoggedOut) {
      return false;
    }

    try {
      const biometricsStatus =
        await this.biometricsService.getBiometricsStatusForUser(targetUserId);
      return biometricsStatus === BiometricsStatus.Available;
    } catch (error) {
      this.logService.error("[HeadlessUnlockService] Failed to check biometrics status", error);
      return false;
    }
  }

  /**
   * Attempts to unlock the vault for the given user (or the active account) without
   * opening or focusing the desktop application window.
   *
   * Concurrent calls for the same user share a single in-flight unlock attempt so
   * multiple callers do not trigger duplicate OS authentication prompts.
   *
   * @returns `true` if the vault is unlocked (either already unlocked or unlocked headlessly),
   *   `false` if headless unlock is unavailable, cancelled, or fails.
   */
  async unlockHeadlessly(userId?: UserId): Promise<boolean> {
    const targetUserId = await this.resolveUserId(userId);
    if (targetUserId == null) {
      return false;
    }

    const status = await firstValueFrom(this.authService.authStatusFor$(targetUserId));
    if (status === AuthenticationStatus.Unlocked) {
      return true;
    }
    if (status === AuthenticationStatus.LoggedOut) {
      return false;
    }

    const existing = this.inFlightUnlocks.get(targetUserId);
    if (existing != null) {
      return existing;
    }

    const unlockPromise = this.performHeadlessUnlock(targetUserId).finally(() => {
      this.inFlightUnlocks.delete(targetUserId);
    });
    this.inFlightUnlocks.set(targetUserId, unlockPromise);

    return unlockPromise;
  }

  private async performHeadlessUnlock(userId: UserId): Promise<boolean> {
    try {
      const autoUnlocked = await this.unlockService.unlockWithAutoUnlockKey(userId);
      if (autoUnlocked) {
        this.logService.info("[HeadlessUnlockService] Vault unlocked via auto-unlock key");
        return true;
      }
    } catch (error) {
      this.logService.error(
        "[HeadlessUnlockService] Failed to unlock vault via auto-unlock key",
        error,
      );
    }

    let biometricsStatus: BiometricsStatus;
    try {
      biometricsStatus = await this.biometricsService.getBiometricsStatusForUser(userId);
    } catch (error) {
      this.logService.error("[HeadlessUnlockService] Failed to check biometrics status", error);
      return false;
    }

    if (biometricsStatus !== BiometricsStatus.Available) {
      this.logService.debug(
        `[HeadlessUnlockService] Biometric unlock unavailable (status: ${biometricsStatus})`,
      );
      return false;
    }

    try {
      await this.unlockService.unlockWithBiometrics(userId);
      this.logService.info("[HeadlessUnlockService] Vault unlocked headlessly via biometrics");
      return true;
    } catch (error) {
      this.logService.info("[HeadlessUnlockService] Headless biometric unlock failed", error);
      return false;
    }
  }

  private async resolveUserId(userId?: UserId): Promise<UserId | null> {
    if (userId != null) {
      return userId;
    }

    const activeAccount = await firstValueFrom(this.accountService.activeAccount$);
    return activeAccount?.id ?? null;
  }
}
