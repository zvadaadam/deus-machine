import { useDeviceClientSelector, type DeviceClient } from "@expo/hub-client";
import { shallow } from "zustand/shallow";

const pick = ({
  status,
  error,
  framePresented,
  inputError,
  screen,
  foregroundApp,
  accessibility,
  accessibilityPending,
  accessibilityError,
  refreshAccessibility,
  screenshot,
  pressButton,
  sendTouch,
  orientation,
  orientationUnavailable,
  capabilities,
  setOrientation,
  rotate,
}: DeviceClient) => ({
  status,
  error,
  framePresented,
  inputError,
  screen,
  foregroundApp,
  accessibility,
  accessibilityPending,
  accessibilityError,
  refreshAccessibility,
  screenshot,
  pressButton,
  sendTouch,
  orientation,
  orientationUnavailable,
  capabilities,
  setOrientation,
  rotate,
});

/** What the pane needs of the connection. It does not hear the logs and the metrics. */
export const usePhoneClient = () => useDeviceClientSelector(pick, shallow);
export type PhoneClient = ReturnType<typeof usePhoneClient>;

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * A simulator without a Home button takes the button for its open apps and does nothing (iOS 27).
 * So a finger goes up from the bottom edge and rests, as on the phone itself.
 */
export async function switchApps(
  { pressButton, sendTouch }: Pick<PhoneClient, "pressButton" | "sendTouch">,
  byFinger: boolean
) {
  if (!byFinger) return pressButton("appSwitcher");
  const x = 0.5;
  const [from, to] = [0.99, 0.6];
  sendTouch({ phase: "begin", x, y: from });
  // It keeps moving a little as it rests. A still finger is not told of, and then iOS takes the
  // way up for a flick to Home.
  for (let step = 1; step <= 60; step++) {
    await wait(16);
    sendTouch({ phase: "move", x, y: Math.max(to, from - step * 0.02) + (step % 2) * 0.002 });
  }
  sendTouch({ phase: "end", x, y: to });
}
