"""
Safety net for the seeded game templates.

Every mission must:
  * NOT pass when run against the untouched starter template (otherwise kids
    get a free "mission complete" without writing any code), and
  * for `variable_changed` missions, the FIRST assignment the validator finds
    must be the documented old value (the validator uses the first regex hit).

Every template must also compile as valid Python.
"""
import json
import re

import pytest


@pytest.fixture
def seeded(app):
    from app import init_db
    init_db()
    return app


def _all_games_and_missions():
    from app import Game, Mission
    for game in Game.query.order_by(Game.sort_order).all():
        missions = Mission.query.filter_by(game_id=game.id).order_by(Mission.order).all()
        yield game, missions


def test_every_template_compiles(seeded):
    games = list(_all_games_and_missions())
    assert len(games) >= 7
    for game, _ in games:
        compile(game.template_code, f'<{game.name}>', 'exec')


def test_no_mission_passes_on_untouched_template(seeded, client, test_user):
    checked = 0
    for game, missions in _all_games_and_missions():
        for mission in missions:
            resp = client.post(
                f'/api/missions/{mission.id}/validate',
                json={'user_id': test_user, 'code': game.template_code},
            )
            data = json.loads(resp.data)
            assert data['success'] is False, (
                f'{game.name} mission #{mission.order} "{mission.title}" '
                f'passes on the starter template'
            )
            checked += 1
    assert checked > 30


def test_variable_changed_missions_find_documented_old_value(seeded):
    for game, missions in _all_games_and_missions():
        for mission in missions:
            if mission.validation_type != 'variable_changed':
                continue
            data = json.loads(mission.validation_data)
            matches = re.findall(rf"{data['variable']}\s*=\s*([^\n]+)", game.template_code)
            assert matches, f'{game.name}: no assignment to {data["variable"]}'
            first = re.sub(r'\s+#.*$', '', matches[0]).strip()
            assert first == str(data['old_value']), (
                f'{game.name} mission "{mission.title}": first {data["variable"]} '
                f'assignment is {first!r}, expected {data["old_value"]!r}'
            )


def test_variable_changed_missions_pass_after_edit(seeded, client, test_user):
    """Changing the documented value should complete the mission."""
    for game, missions in _all_games_and_missions():
        for mission in missions:
            if mission.validation_type != 'variable_changed':
                continue
            data = json.loads(mission.validation_data)
            old = str(data['old_value'])
            wanted = data.get('new_value_pattern', '')
            if re.fullmatch(r'\d+', wanted):
                new = wanted  # mission asks for one exact value
            elif old.startswith('"'):
                new = '"#123456"'
            else:
                new = str(int(old) + 1)
            pattern = rf"({data['variable']}\s*=\s*){re.escape(old)}"
            edited = re.sub(pattern, rf'\g<1>{new}', game.template_code, count=1)
            assert edited != game.template_code
            resp = client.post(
                f'/api/missions/{mission.id}/validate',
                json={'user_id': test_user, 'code': edited},
            )
            assert json.loads(resp.data)['success'] is True, (
                f'{game.name} mission "{mission.title}" did not pass after edit'
            )
