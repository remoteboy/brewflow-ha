# BrewFlow HA

A fermentation schedule controller for Home Assistant. Build custom multi-step fermentation schedules, automate temperature control, receive step notifications, and track your brew history — all from your HA dashboard.

![BrewFlow Card](images/empty-screen.png)

---

## Features

- **Schedule builder** — create reusable fermentation schedules with any number of steps
- **Temperature control** — automatically sets your temperature controller at each step
- **Step notifications** — push notifications when each step starts
- **Auto-advance** — timed steps advance automatically; manual steps wait for your confirmation
- **Run logging** — full history of every fermentation run with step-by-step timing
- **Native HA storage** — all data stored in HA's `.storage/` directory, no external dependencies

---

## Requirements

- Home Assistant 2023.x or later
- A climate entity for your temperature controller (Inkbird ITC-308 WiFi, STC-1000, or any HA-compatible thermostat)
- A notify service (mobile app, Telegram, etc.) for step notifications

---

## Installation

### Manual

1. **Copy the custom component**

   Copy the `custom_components/brewflow/` folder to your HA config directory:

   ```
   /config/custom_components/brewflow/
   ```

2. **Copy the Lovelace card**

   Copy `www/brewflow-card.js` to your HA www directory:

   ```
   /config/www/brewflow-card.js
   ```

3. **Copy the automation package**

   Copy `packages/brewflow.yaml` to your HA packages directory:

   ```
   /config/packages/brewflow.yaml
   ```

   If you don't have a packages directory set up, add this to your `configuration.yaml`:

   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```

4. **Register the component**

   Add the following to your `configuration.yaml`:

   ```yaml
   brewflow:
   ```

5. **Restart Home Assistant**

6. **Register the Lovelace resource**

   Go to **Settings → Dashboards → Resources** (via the ⋮ menu) and add:

   ```
   URL: /local/brewflow-card.js
   Type: JavaScript module
   ```

7. **Add the card to your dashboard**

   Edit your dashboard and add a manual card:

   ```yaml
   type: custom:brewflow-card
   ```

8. **Configure BrewFlow**

   Click the ⚙ icon on the card and enter:
   - **Climate entity ID** — the entity ID of your temperature controller (e.g. `climate.itc_308_wifi`)
   - **Notify target** — your notify service (e.g. `notify.mobile_app_my_phone`)

---

## Usage

### Creating a schedule

1. Click **+ New schedule** in the Schedule library section
2. Enter the schedule name, yeast, batch size, and gravity targets
3. Add steps — each step can have a target temperature, duration, notification message, and a manual advance flag
4. Click **Save**

### Running a fermentation

1. Click **Launch** next to a schedule in the library
2. BrewFlow will set your temperature controller to the first step's setpoint and send a notification
3. Timed steps advance automatically; manual steps wait until you click **Advance step**
4. Click **Stop** to end a run early — the run log is saved

### Viewing run history

Click the 📋 icon in the card header to view all past and active runs. Each run is collapsible and shows a full step log with timestamps, durations, and advance methods.

---

## Data storage

All data is stored in Home Assistant's native `.storage/` directory:

| Store | Contents |
|-------|----------|
| `brewflow_schedules` | Schedule library |
| `brewflow_runs` | Run history and step logs |
| `brewflow_config` | Climate entity and notify target |
| `brewflow_state` | Active fermentation state |

---

## Services

BrewFlow registers the following services, accessible from **Developer Tools → Actions**:

| Service | Description |
|---------|-------------|
| `brewflow.set_config` | Set climate entity and notify target |
| `brewflow.save_schedule` | Save a schedule |
| `brewflow.list_schedules` | Fire event with all schedules |
| `brewflow.get_schedule` | Fire event with a single schedule |
| `brewflow.delete_schedule` | Delete a schedule |
| `brewflow.launch` | Launch a schedule run |
| `brewflow.advance` | Advance to the next step |
| `brewflow.stop` | Stop the active run |
| `brewflow.list_runs` | Fire event with all run logs |
| `brewflow.delete_run` | Delete a run log |
| `brewflow.clear_state` | Force-reset active state (recovery tool) |
| `brewflow.check_timer` | Internal — called by the timer automation |

---

## Roadmap

- [ ] HACS distribution
- [ ] Config flow (setup via Settings → Integrations, no `configuration.yaml` edit)
- [ ] Gravity checkpoint integration (iSpindel, RAPT Pill, Brewfather API)
- [ ] Temperature history chart per run
- [ ] Multiple concurrent fermentation runs
- [ ] Schedule import/export

---

## Contributing

Pull requests welcome. Please open an issue first for significant changes.

---

## Licence

MIT
