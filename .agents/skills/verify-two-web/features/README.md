# TWO web verification map

Start with [Launch and Doctor](../SKILL.md) as a visitor. Run each recipe in full. Record a failure with the path and missing precondition if a fixture lacks the required data. Keep other entry points separate in the report.

| Journey | Entry points | Proof |
| --- | --- | --- |
| [Choose and share a game](game-picker.md) | Direct link, crossplay checker via FAQ, shared pick | A second tab restores the game and group |
| [Show and hide past events](past-events.md) | Closed list, expanded link, history | Cards and the address agree after Back and Forward |
| [Search the schedule](event-search.md) | Saved search, search box | The first upcoming card highlights the query in its title and excerpt |
| [Copy a calendar subscription](subscription.md) | Events and past events | The clipboard receives the feed URL without the search query |

Use the Kit cases. Playwright intercepts calendar requests at `https://calendar.example.test`. Never open these URLs outside the fixture. These checks cover browser behavior with synthetic data. They cannot establish Worker routing, database persistence, or a real subscription.
