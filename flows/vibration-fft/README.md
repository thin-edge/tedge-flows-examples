## vibration-fft

Vibration monitoring for variable-speed fans. The flow runs a fast Fourier transform (FFT) on overlapping windows of accelerometer data, a short-time Fourier transform (STFT), and turns the spectra into feature measurements, an imbalance alarm, spectrum events and run-up captures.

### Problem

Spectral vibration analysis needs raw accelerometer data at a few kHz. At 4096 samples per second and 16 bits per sample, one sensor axis produces about 700 MB per day, which is too much to send to the cloud. Most of the value is in a few numbers: the overall vibration level and the amplitudes at multiples of the running speed, at the blade pass frequency and at the bearing defect frequencies.

Fans on variable-speed drives add a second problem: the running speed changes, so fixed frequency bands drift away from the lines they should track, and every start passes through the resonances of the structure.

### How it works

1. **Window**: every 2048 samples (0.5 s at 4096 Hz) the flow analyzes the last 4096 samples, so consecutive windows overlap by half.
2. **Spectrum**: Hann window, radix-2 FFT and single-sided RMS amplitudes, integrated to velocity in mm/s. The resolution is 1 Hz.
3. **Running speed**: the strongest narrow line between 5 and 60 Hz, refined by parabolic interpolation, so no tachometer is needed. Broad humps (a structural resonance excited by noise) and isolated stray lines are rejected, so a stopped fan does not appear to run.
4. **Features**: velocity RMS from 10 to 1000 Hz and the line amplitudes at 1x and 2x running speed, at the blade pass frequency (blades x speed) and at the bearing outer race frequency (BPFO), averaged into one measurement every 20 windows (10 s).
5. **Alarm**: raised when the 1x amplitude (imbalance) exceeds `limit_order_1x`, cleared when it drops below 90% of the limit.
6. **Spectrum snapshot**: the RMS average of the last 4 spectra from 0 to 1000 Hz, sent as an event every 1800 windows (15 minutes). The event is about 9 KB and fits in one MQTT message to Cumulocity.
7. **Run-up capture**: when the speed rises faster than 0.3 Hz/s, the flow records the spectra from 0 to 250 Hz, including the 8 s before the trigger, until the speed is stable again. The capture reports the speed at which the 1x amplitude peaked (the resonance) and a suggested skip band of ±5% around it for the drive.
8. **Teach-in**: a message on the control topic records a baseline spectrum from the next 8 stable windows and sends it as an event.

### Input

One message per frame and device on `sensors/vibration/<device>`. The last topic segment becomes the thin-edge.io device name.

```json
{
  "time": "2026-11-28T09:33:47.000Z",
  "fs": 4096,
  "unit": "m/s2",
  "samples": [0.01234, -0.04567, 0.03321]
}
```

- `samples`: acceleration in m/s², in time order. The flow buffers samples across frames; frames of 4096 samples (1 s) work well.
- `fs`: sample rate in Hz.
- `time`: time of the first sample. A frame that does not continue the previous one (a gap of more than 0.5 s) starts a new stream.

A teach-in is requested on `vibration/control/<device>`:

```json
{ "action": "teach-in", "windows": 8 }
```

### Output

| Topic                                        | Content                                                                                   | In Cumulocity                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------- |
| `te/device/<device>///m/vibration`           | `velocity_rms`, `speed` (rpm), `order_1x`, `order_2x`, `blade_pass`, `bearing_bpfo`       | Measurement `vibration`                      |
| `te/device/<device>///a/vibration_imbalance` | Major alarm, retained; an empty message clears it                                         | Alarm                                        |
| `te/device/<device>///e/vibration_spectrum`  | `spectrum` fragment with the amplitudes in mm/s RMS, resolution, markers and the 1x limit | Event                                        |
| `te/device/<device>///e/vibration_baseline`  | Same fragment, after a teach-in                                                           | Event                                        |
| `vibration/capture/<device>`                 | Event summary and attachment content (`runup.json`)                                       | Event with attachment, created by the helper |

A spectrum event, with the amplitude array shortened:

```json
{
  "text": "Vibration spectrum",
  "time": "2026-11-28T09:34:42.500Z",
  "spectrum": {
    "quantity": "velocity",
    "unit": "mm/s",
    "scaling": "rms",
    "f0": 0,
    "df": 1,
    "fs": 4096,
    "n": 4096,
    "window": "hann",
    "averages": 4,
    "speed_hz": 24.651,
    "blades": 8,
    "velocity_rms": 3.118,
    "markers": {
      "1x": 24.651,
      "2x": 49.302,
      "3x": 73.953,
      "bpf": 197.208,
      "bpfo": 88.004
    },
    "limits": [
      { "name": "1x", "from_hz": 19.721, "to_hz": 29.581, "value": 2.2 }
    ],
    "amplitudes": [0, 0, 0.0696, 0.0511]
  }
}
```

The amplitudes are bin values. A line that falls between two bins reads up to 1.4 dB lower in its peak bin; the features use the line amplitude, which sums the power of the bins within ±2 of the line.

### Run-up captures as event attachments

Flow steps cannot make HTTP requests, so the captures need a helper process next to the flow. The helper subscribes to `vibration/capture/+`, writes `attachment.content` of each message to `runup.json`, and calls `tedge upload c8y`, which creates the event and attaches the file:

```sh
tedge upload c8y --file runup.json --mime-type application/json \
    --type vibration_runup \
    --text "Run-up from 0 to 1,480 rpm, resonance at 958 rpm" \
    --json '{"runup": {"resonance_rpm": 958, "skip_band_rpm": [910, 1006]}}' \
    --device-id "<main device id>:device:<device>"
```

`runup.json` holds the capture in the format `vibration-runup-v1`: the frame times `t` in seconds, the estimated speed per frame `speed_hz`, the 1x amplitude per frame `order_1x`, and `amplitudes`, one array of velocity amplitudes from 0 to 250 Hz per frame.

### Configuration

Copy `params.toml.template` to `params.toml` and adjust as needed:

```toml
# Number of fan blades. The flow tracks the blade pass frequency at blades x running speed.
blades = 8

# Bearing outer race defect frequency as a multiple of running speed (from the bearing data sheet).
bpfo_order = 3.57

# Alarm limit for the 1x (imbalance) amplitude in mm/s RMS. 0 disables the alarm.
limit_order_1x = 2.2

# Analysis windows between two spectrum events (1800 windows = 15 minutes).
snapshot_every = 1800

# Analysis windows between two feature measurements (20 windows = 10 s).
measure_every = 20
```

Every other value in `DEFAULTS` in `src/main.ts`, such as the FFT length `n`, the speed search range or the run-up trigger rate, can be set with a `config.<name>` entry in `flow.toml`.

### Example

Build the flow, then feed it 12 s of a simulated fan with imbalance (1x 2.8 mm/s, 2x 0.7 mm/s and blade pass 1.1 mm/s at 1,482 rpm):

```sh
npm run build

node -e '
const fs = 4096, f = 24.7;
const tone = (v, hz, t) => Math.SQRT2 * v * 1e-3 * 2 * Math.PI * hz * Math.sin(2 * Math.PI * hz * t);
for (let s = 0; s < 12; s++) {
  const samples = Array.from({ length: fs }, (_, i) => {
    const t = s + i / fs;
    return +(tone(2.8, f, t) + tone(0.7, 2 * f, t) + tone(1.1, 8 * f, t)).toFixed(5);
  });
  const time = new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  console.log(`[sensors/vibration/fan-01] ${JSON.stringify({ time, fs, unit: "m/s2", samples })}`);
}' | tedge flows test --flows-dir .
```

```text title="Output"
[te/device/fan-01///m/vibration] {"time":"2026-01-01T00:00:11.500Z","vibration":{"velocity_rms":3.091,"speed":1479,"order_1x":2.802,"order_2x":0.7,"blade_pass":1.1,"bearing_bpfo":0}}
[te/device/fan-01///a/vibration_imbalance] {"severity":"major","time":"2026-01-01T00:00:11.500Z","text":"1x vibration is 2.802 mm/s, above the 2.2 mm/s limit (likely imbalance)"}
```

### Limitations

- **Processing cost**: a 4096-point FFT with window and peak search takes about 10 ms in the flows runtime (QuickJS) on an Apple Silicon Mac. Measure on the target device with `tedge config set flows.stats.on_message true` before raising the sample rate or the FFT length.
- **Speed estimate**: the 1x line must lie between 5 and 60 Hz (300 to 3,600 rpm) and stand out from the noise floor. Change `speed_min_hz` and `speed_max_hz` in `flow.toml` for other machines.
- **Limits**: the alarm limit is an example value, not a value from a vibration severity standard.
- **State**: averages and the run-up history are kept in memory and start over when the flow reloads.

## Using it

### Install dependencies

```sh
npm install
```

### Run tests

```sh
npm run test
```

### Create package

```sh
npm run build
```

The output package (a standalone JavaScript file) is under `./lib/main.js`.
