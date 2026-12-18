import { useCallback, useEffect, useState } from "react";
import { API } from "../lib/api";

export interface ClientMessagingPolicy {
  confirmBeforeClientMessage: boolean;
  receiptEnabled: boolean;
  autoBillingEnabled: boolean;
  loaded: boolean;
}

const DEFAULT_POLICY: ClientMessagingPolicy = {
  confirmBeforeClientMessage: true,
  receiptEnabled: true,
  autoBillingEnabled: false,
  loaded: false,
};

const POLICY_EVENT = "teltech:client-messaging-policy-updated";

let cachedPolicy: ClientMessagingPolicy = { ...DEFAULT_POLICY };
let inflight: Promise<ClientMessagingPolicy> | null = null;

export function notifyClientMessagingPolicyUpdated(partial: Partial<ClientMessagingPolicy>): void {
  cachedPolicy = {
    ...cachedPolicy,
    ...partial,
    loaded: true,
  };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(POLICY_EVENT, { detail: cachedPolicy }));
  }
}

export async function fetchClientMessagingPolicy(force = false): Promise<ClientMessagingPolicy> {
  if (!force && cachedPolicy.loaded) {
    return cachedPolicy;
  }
  if (!force && inflight) {
    return inflight;
  }
  inflight = API.get<{ settings?: Partial<ClientMessagingPolicy> }>("/whatsapp/settings")
    .then((res) => {
      const s = res?.settings;
      cachedPolicy = {
        confirmBeforeClientMessage: s?.confirmBeforeClientMessage ?? true,
        receiptEnabled: s?.receiptEnabled ?? true,
        autoBillingEnabled: s?.autoBillingEnabled ?? false,
        loaded: true,
      };
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(POLICY_EVENT, { detail: cachedPolicy }));
      }
      return cachedPolicy;
    })
    .catch(() => ({
      ...cachedPolicy,
      loaded: true,
    }))
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function useClientMessagingPolicy(): ClientMessagingPolicy & { refresh: () => Promise<ClientMessagingPolicy> } {
  const [policy, setPolicy] = useState<ClientMessagingPolicy>(cachedPolicy);

  const refresh = useCallback(() => fetchClientMessagingPolicy(true), []);

  useEffect(() => {
    let active = true;
    void fetchClientMessagingPolicy(false).then((next) => {
      if (active) setPolicy(next);
    });
    const onUpdated = (event: Event) => {
      const custom = event as CustomEvent<ClientMessagingPolicy>;
      if (active && custom.detail) {
        setPolicy(custom.detail);
      }
    };
    window.addEventListener(POLICY_EVENT, onUpdated);
    return () => {
      active = false;
      window.removeEventListener(POLICY_EVENT, onUpdated);
    };
  }, []);

  return { ...policy, refresh };
}
