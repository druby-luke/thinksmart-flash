// node-usb's WebUSB, made to behave like Chrome's where it matters: a transfer on a device that has gone
// away (reboot, unplug) fails with a DOMException named "NetworkError", which Tango and our pipe treat as
// a disconnect. node-usb throws a plain Error ("LIBUSB_TRANSFER_NO_DEVICE") instead.
// Node tools now, the Electron transport in P8.
import { WebUSB, WebUSBDevice } from 'usb';

const GONE = /NO_DEVICE|LIBUSB_ERROR_IO|LIBUSB_TRANSFER_ERROR|LIBUSB_ERROR_PIPE/;
let patched = false;

function patch() {
  if (patched) return;
  patched = true;
  const proto = WebUSBDevice.prototype as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const name of ['transferIn', 'transferOut', 'controlTransferIn', 'controlTransferOut', 'releaseInterface', 'close']) {
    const orig = proto[name]!;
    proto[name] = async function (this: unknown, ...args: unknown[]) {
      try {
        return await orig.apply(this, args);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (GONE.test(msg)) throw new DOMException(`The device was disconnected (${msg}).`, 'NetworkError');
        throw e;
      }
    };
  }
}

export function nodeWebUsb(): USB {
  patch();
  return new WebUSB({ allowAllDevices: true }) as unknown as USB;
}
