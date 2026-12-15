// Camera access: permission, device choice (front / back / external),
// friendly error messages.

export class Camera {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.deviceId = localStorage.getItem('cs.camera') || '';
  }

  static supported() {
    return !!navigator.mediaDevices?.getUserMedia;
  }

  async start(deviceId = this.deviceId) {
    this.stop();
    const video = deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
      : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    } catch (err) {
      if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
        localStorage.removeItem('cs.camera');
        this.deviceId = '';
        return this.start('');
      }
      throw err;
    }
    await this.attach(stream);
    const track = stream.getVideoTracks()[0];
    this.deviceId = track?.getSettings?.().deviceId || deviceId || '';
    if (this.deviceId) localStorage.setItem('cs.camera', this.deviceId);
    return stream;
  }

  async attach(stream) {
    this.stream = stream;
    this.video.srcObject = stream;
    this.video.muted = true;
    this.video.playsInline = true;
    await this.video.play().catch(() => {});
    if (!this.video.videoWidth) {
      await new Promise((res) => this.video.addEventListener('loadedmetadata', res, { once: true }));
    }
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  async listDevices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput');
  }

  static explain(err) {
    if (!window.isSecureContext) {
      return 'Камерата работи само през защитена връзка (https://) или на localhost. Отвори сайта през такъв адрес.';
    }
    switch (err?.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return 'Достъпът до камерата е отказан. Разреши го от иконата с катинарче до адреса и опитай отново.';
      case 'NotFoundError':
      case 'OverconstrainedError':
        return 'Не открих камера. Свържи камера или пробвай демо режима.';
      case 'NotReadableError':
        return 'Камерата е заета от друго приложение. Затвори го и опитай отново.';
      default:
        return `Камерата не стартира (${err?.message || err}).`;
    }
  }
}
