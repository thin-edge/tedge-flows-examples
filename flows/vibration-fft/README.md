## vibration-fft

Vibration monitoring for variable-speed fans. The flow runs a fast Fourier transform (FFT) on overlapping windows of accelerometer data, a short-time Fourier transform (STFT), and turns the spectra into feature measurements, an imbalance alarm, spectrum events and run-up recordings.

### Problem

Spectral vibration analysis needs raw accelerometer data at a few kHz. At 4096 samples per second and 16 bits per sample, one sensor axis produces about 700 MB per day, which is too much to send to the cloud. Most of the value is in a few numbers: the overall vibration level and the amplitudes at multiples of the running speed, at the blade pass frequency and at the bearing defect frequencies.

Fans on variable-speed drives add a second problem: the running speed changes, so fixed frequency bands drift away from the lines they should track, and every start passes through the resonances of the structure.

### How it works

1. **Window**: every 2048 samples (0.5 s at 4096 Hz) the flow analyzes the last 4096 samples, so consecutive windows overlap by half.
2. **Spectrum**: mean removal (DC offset and static gravity), Hann window, radix-2 FFT and single-sided RMS amplitudes, integrated to velocity in mm/s. The resolution is 1 Hz.
3. **Running speed**: the strongest line between 5 and 60 Hz, if it is narrow and stands out from the noise floor, refined by parabolic interpolation, so no tachometer is needed. Broad humps (a structural resonance excited by noise) and isolated stray readings are rejected, so a stopped fan does not appear to run.
4. **Features**: velocity RMS from 10 to 1000 Hz and the line amplitudes at 1x and 2x running speed, at the blade pass frequency (blades x speed) and at the ball pass frequency of the outer race (BPFO), averaged into one measurement every 20 windows (10 s).
5. **Alarm**: raised when the 1x amplitude (imbalance) exceeds `limit_order_1x`, cleared when it drops below 90% of the limit. After a restart of the mapper the alarm state is unknown, so the first measurement below 90% of the limit clears a possibly stale alarm.
6. **Spectrum snapshot**: the RMS average of the last 4 spectra from 0 to 1000 Hz, sent as an event after every 1800 windows (15 minutes) as soon as the speed stays within 0.2 Hz for 10 windows (5 s). The event is about 9 KB and fits in one MQTT message to Cumulocity.
7. **Run-up recording**: when the fan starts, or when its speed rises faster than 0.3 Hz/s, the flow records the spectra from 0 to 250 Hz, including the 8 s before the trigger, until the speed is stable again. Recordings in which the detected speed rises by less than 2 Hz are discarded. The flow sends the recording as an event: the speed at which the 1x amplitude peaked, reported as a resonance if it lies below 95% of the final speed and the amplitude falls below 1/√2 of the peak on both sides; that half-power band as a suggested skip band for the drive; the speed and 1x amplitude of every window; and a compact spectrogram. For a 30 s run-up the event is about 10 KB and fits in one MQTT message to Cumulocity.
8. **Teach-in**: a message on the control topic records a baseline spectrum from the next 8 stable windows and sends it as an event.

### Running speed

The flow reads the running speed from the spectrum, so no tachometer is needed. A stopped fan still vibrates: neighboring machines and air flow excite its structure, and its resonance shows as a broad hump that must not count as a running speed. These rules separate the running speed from broad humps and noise. Their thresholds are constants in `src/spectrum.ts` and `src/main.ts`.

- **Narrow peak**: the peak must be at least 5 times higher than the spectrum 4 Hz away on both sides. Near the lower end of the search range, the lower reference moves up to the first bin with a value, at least 3 Hz away.
- **Above the noise floor**: the peak must be more than 8 times higher than the median of the search range.
- **Consistent over time**: the flow computes features only when the last 4 speed readings agree within 1 Hz, and starts a run-up recording only after 2 consecutive readings within 2 Hz. In a recording, it discards a reading that is more than 1.5 Hz away from both neighbors and from their midpoint, so readings on a steep ramp stay and single spikes go.
- **2x stronger than 1x**: misalignment can make the 2x line stronger than the 1x line, so the flow also checks half the frequency of the strongest line. If a narrow line there has more than 30% of its amplitude, the flow takes the lower line as 1x.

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
- `fs`: sample rate in Hz, 4096 if not given.
- `time`: time of the first sample, as an ISO 8601 string or a Unix timestamp in seconds or milliseconds. Without a valid time, the flow uses the time the message was received. A frame that does not continue the previous one (a gap of more than 0.5 s, or a different sample rate) starts a new stream.

A teach-in is requested on `vibration/control/<device>`:

```json
{ "action": "teach-in", "windows": 8 }
```

### Output

| Topic                                        | Content                                                                                   | In Cumulocity           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------- |
| `te/device/<device>///m/vibration`           | `velocity_rms`, `speed` (rpm), `order_1x`, `order_2x`, `blade_pass`, `bearing_bpfo`       | Measurement `vibration` |
| `te/device/<device>///a/vibration_imbalance` | Major alarm, retained; an empty message clears it                                         | Alarm                   |
| `te/device/<device>///e/vibration_spectrum`  | `spectrum` fragment with the amplitudes in mm/s RMS, resolution, markers and the 1x limit | Event                   |
| `te/device/<device>///e/vibration_baseline`  | Same fragment, after a teach-in                                                           | Event                   |
| `te/device/<device>///e/vibration_runup`     | `runup` summary, `tracking` (speed and 1x per window) and `spectrogram` fragments         | Event                   |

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

### Run-up events

A run-up event holds three fragments. `runup` summarizes the recording. `tracking` holds the time, the speed and the 1x amplitude of every window (0.5 s), which is enough for a curve of the 1x amplitude over speed. `spectrogram` holds the spectra in a compact form: pairs of windows averaged (1 s steps), pairs of bins combined (2 Hz steps from 0 to 250 Hz, `f0` is the center of the first bin), and levels in whole dB relative to 0.01 mm/s, with quieter bins set to 0. A run-up event, with the arrays shortened:

```json
{
  "text": "Run-up from 0 to 1,480 rpm, resonance at 958 rpm",
  "time": "2026-11-28T09:33:53.500Z",
  "runup": {
    "started": "2026-11-28T09:33:53.500Z",
    "duration_s": 29.5,
    "frames": 60,
    "speed_min_rpm": 0,
    "speed_max_rpm": 1480,
    "resonance_rpm": 958,
    "resonance_order_1x": 8.471,
    "skip_band_rpm": [869, 1072]
  },
  "tracking": {
    "t": [8, 8.5, 9],
    "speed_hz": [7.985, 8.615, 9.229],
    "order_1x": [0.607, 0.702, 0.895]
  },
  "spectrogram": {
    "quantity": "velocity",
    "unit": "dB re 0.01 mm/s",
    "scaling": "rms",
    "f0": 0.5,
    "df": 2,
    "t": [8.25, 9.25, 10.25],
    "speed_hz": [8.3, 9.544, 10.763],
    "levels": [[0, 18, 15, 27, 38, 23, 14, 14, 17, 14, 7, 6]]
  }
}
```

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

- **Processing cost**: one analysis window (FFT, speed estimate and features) takes about 12 ms in `tedge flows test` on an Apple M4, including the parsing of the JSON frames. Measure on the target device with `tedge config set flows.stats.on_message true` before raising the sample rate or the FFT length.
- **Speed estimate**: the 1x line must lie between 5 and 60 Hz (300 to 3,600 rpm) and stand out from the noise floor. In simulations with the noise model of the tests it needs about 0.3 mm/s: a healthy fan (0.9 mm/s at 1,482 rpm, growing with the square of the speed) is found from about 900 rpm, a fan with imbalance (2.8 mm/s) from about 600 rpm. A steady narrow line from another machine or from mains interference can pass as the running speed, and so can a 3x or blade pass line inside the search range that is stronger than 1x (the half-frequency check catches only 2x). To change the search range, for example to the speeds of the fan, add `config.speed_min_hz` and `config.speed_max_hz` to the step in `flow.toml`.
- **Sensor**: the samples must be evenly spaced (hardware-timed sampling) and filtered below half the sample rate (2048 Hz at 4096 Hz) before sampling. Without an anti-aliasing filter, high-frequency vibration such as the switching noise of the drive or a resonance of the sensor mounting appears as false lines between 0 and 1000 Hz.
- **Other machines**: on a belt-driven fan the flow tracks either the motor speed or the fan speed. Below 600 rpm the 1x line lies under the 10 Hz lower limit of the overall velocity RMS: set `band_low_hz` to 2, as ISO 20816-3 does for machines from 120 to 600 rpm. Fans below 300 rpm also need a longer FFT (`n`) and a lower search range.
- **Close orders**: at 1 Hz resolution, lines closer than about 4 Hz fall into the same 5-bin sum, for example a BPFO of 3.05 x running speed next to 3x.
- **Resonances**: without a phase reference from a tachometer, a peak of the 1x amplitude is a resonance candidate, and only the highest peak of a run-up is reported. A peak within 5% of the final speed counts as the operating point and shows up as a high 1x amplitude instead. The precision depends on the ramp: in simulations, ramps of 15 s or longer place the resonance at the peak of the 1x amplitude, ramps of 5 to 12 s within about 5%, and a start within 3 s is not recorded. Drives set skip frequencies in output Hz: convert the skip band with the ratio of drive frequency to fan speed (pole pairs, slip and any belt ratio). The half-power band is a starting point; widen it if the vibration at its edges still exceeds the limit.
- **Bearing faults**: the flow tracks BPFO only, one of the four bearing defect frequencies (with BPFI, BSF and FTF). In the velocity spectrum it typically shows only at a later stage of damage, because the integration to velocity attenuates high frequencies. Early bearing damage shows in the envelope spectrum of high-frequency acceleration, which needs a higher sample rate than 4096 Hz and which the flow does not compute.
- **Baseline**: the teach-in stores a spectrum in Hz at the speed of the teach-in, which compares well only with spectra at a similar speed.
- **Alarms and limits**: only the 1x amplitude raises an alarm; use smart rules in Cumulocity for the other values. The alarm limit is an example value. Choose limits from a vibration severity standard or from the history of the machine.
- **Devices**: the parameters apply to all devices of the flow. Each input topic carries one sensor axis and becomes one device, so a 3-axis sensor needs 3 topics. A single radial axis can miss misalignment, which often shows mainly in the axial direction. A stopped fan and a failed sensor both send no measurements.
- **State**: averages and the run-up history are kept in memory and start over when the flow reloads. The alarm state is kept in the script context, which survives a reload but not a restart of the mapper.
- **Memory**: the flows runtime has a 16 MiB heap by default (`flows.memory.heap_size`). In a test, run-up recordings of 10 sensor axes at the same time fit, 12 did not.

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
