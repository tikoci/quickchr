# LACP timelines, single pair (#432)

From `fallback-ids.py` on the captures of `runs/single`, which were not kept. Column meanings are in the script.

| Run | Build | Variant | Step | Stream via | Gap, s | Primary quiet | Own ID | Shared again | host1 out/in | host2 out/in | Rejoin: primary back/C+D, host1 C+D |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1-lacp-fallback-7.26rc2 | 7.26rc2 | --lacp-fallback | hang | switch1 | 2.6 | -0.4 | 14.5 | 21.4 | -/- | -/- | 20.6/20.6/21.6 |
| 1-lacp-fallback-7.26rc2 | 7.26rc2 | --lacp-fallback | reboot | switch1 | 6.1 | 0.8 | 1.6 | 16.5 | 1.8/7.4 | 1.6/7.5 | 7.6/16.7/16.6 |
| 1-lacp-fallback-7.26rc4 | 7.26rc4 | --lacp-fallback | hang | switch1 | 2.6 | -0.4 | 14.5 | 21.4 | -/- | -/- | 20.6/20.6/21.7 |
| 1-lacp-fallback-7.26rc4 | 7.26rc4 | --lacp-fallback | reboot | switch1 | 6.2 | 0.7 | 1.6 | 16.4 | 1.8/7.5 | 2.0/7.6 | 8.2/16.7/16.7 |
| 1-no-lacp-fallback-7.26rc2 | 7.26rc2 | --no-lacp-fallback | hang | switch1 | 2.9 | -0.1 | - | - | -/- | -/- | 20.6/20.6/21.0 |
| 1-no-lacp-fallback-7.26rc2 | 7.26rc2 | --no-lacp-fallback | reboot | switch1 | 6.2 | 1.1 | - | - | -/- | -/- | 7.5/16.1/10.0 |
| 1-no-lacp-fallback-7.26rc4 | 7.26rc4 | --no-lacp-fallback | hang | switch1 | 2.9 | -0.1 | - | - | -/- | -/- | 20.6/20.9/20.6 |
| 1-no-lacp-fallback-7.26rc4 | 7.26rc4 | --no-lacp-fallback | reboot | switch1 | 4.8 | 0.8 | - | - | -/- | -/- | 9.3/16.5/11.7 |
| 2-lacp-fallback-7.26rc2 | 7.26rc2 | --lacp-fallback | hang | switch1 | 3.0 | 0.1 | 10.3 | 21.5 | -/- | -/- | 20.7/20.7/21.7 |
| 2-lacp-fallback-7.26rc2 | 7.26rc2 | --lacp-fallback | reboot | switch1 | 6.4 | 1.2 | 1.6 | 16.5 | 1.8/7.7 | 1.8/7.0 | 9.7/16.9/16.7 |
| 2-lacp-fallback-7.26rc4 | 7.26rc4 | --lacp-fallback | hang | switch1 | 3.1 | 0.1 | 14.4 | 21.6 | -/- | -/- | 20.9/21.9/21.8 |
| 2-lacp-fallback-7.26rc4 | 7.26rc4 | --lacp-fallback | reboot | switch1 | 6.6 | 1.4 | 1.4 | 16.6 | 1.7/7.9 | 1.3/7.6 | 9.3/17.1/16.8 |
| 2-no-lacp-fallback-7.26rc2 | 7.26rc2 | --no-lacp-fallback | hang | switch1 | 3.2 | 0.3 | - | - | -/- | -/- | 20.7/20.7/20.8 |
| 2-no-lacp-fallback-7.26rc2 | 7.26rc2 | --no-lacp-fallback | reboot | switch1 | 9.9 | 1.4 | - | - | -/- | -/- | 9.4/16.6/11.8 |
| 2-no-lacp-fallback-7.26rc4 | 7.26rc4 | --no-lacp-fallback | hang | switch1 | 2.7 | 0.1 | - | - | -/- | -/- | 21.3/21.3/21.4 |
| 2-no-lacp-fallback-7.26rc4 | 7.26rc4 | --no-lacp-fallback | reboot | switch1 | 5.6 | 1.5 | - | - | -/- | -/- | 9.1/17.0/11.5 |
| 3-lacp-fallback-7.26rc2 | 7.26rc2 | --lacp-fallback | hang | switch1 | 3.2 | -0.7 | 9.4 | 21.2 | -/- | -/- | 20.3/21.6/21.4 |
| 3-lacp-fallback-7.26rc2 | 7.26rc2 | --lacp-fallback | reboot | switch1 | 6.5 | 0.1 | 1.4 | 16.2 | 1.6/6.8 | 1.5/7.5 | 9.0/16.5/16.4 |
| 3-lacp-fallback-7.26rc4 | 7.26rc4 | --lacp-fallback | hang | switch1 | 2.5 | -0.9 | 14.0 | 21.3 | -/- | -/- | 20.1/20.1/21.5 |
| 3-lacp-fallback-7.26rc4 | 7.26rc4 | --lacp-fallback | reboot | switch1 | 6.1 | 0.3 | 1.1 | 17.3 | 1.3/6.9 | 1.2/6.9 | 10.6/17.8/17.5 |
| 3-no-lacp-fallback-7.26rc2 | 7.26rc2 | --no-lacp-fallback | hang | switch1 | 3.2 | -0.8 | - | - | -/- | -/- | 20.2/20.6/20.5 |
| 3-no-lacp-fallback-7.26rc2 | 7.26rc2 | --no-lacp-fallback | reboot | switch1 | 5.7 | 1.1 | - | - | -/- | -/- | 8.1/16.0/10.6 |
| 3-no-lacp-fallback-7.26rc4 | 7.26rc4 | --no-lacp-fallback | hang | switch1 | 2.9 | -0.9 | - | - | -/- | -/- | 20.5/20.8/20.7 |
| 3-no-lacp-fallback-7.26rc4 | 7.26rc4 | --no-lacp-fallback | reboot | switch1 | 5.4 | 0.2 | - | - | -/- | -/- | 8.4/16.1/10.9 |
