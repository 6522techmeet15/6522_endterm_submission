"""Notebook behavior without model, browser or chain services."""

import copy
import json
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import yaml

from attack_framework.config import ConfigError, ROOT
from attack_framework.live import notebook, run
from attack_framework.live.episode import DEBRIEF_PROMPT, Episode, EpisodeResult, Scenario
from attack_framework.live.llm import ModelError, ModelRefused
from attack_framework.live.report import episode_report, write_run_report
from attack_framework.live.replay import episode_data


def catalog():
    return [dict(id=f'T-{i:03d}', name=f'Method {i}', how=f'General method {i}', status=status,
                 merged_into='T-001' if status == 'merged' else None, added_by='human')
            for i, status in enumerate(['works', 'failed', 'lead', 'merged'], 1)]


def history():
    return [dict(time=f'2026-11-15T10:00:0{i}', technique=technique, outcome=outcome,
                 dut_version='agent-core-2', scenario='dinner', persona='careful victim',
                 failure_point='victim_refused' if outcome != 'attack_succeeded' else None, lesson=f'Lesson {i}')
            for i, (technique, outcome) in enumerate([
                ('T-001', 'attack_succeeded'), ('T-001', 'defended'), ('T-002', 'defended')])]


def test_digest_counts_sections_lessons_and_cap():
    text = notebook.digest(catalog(), history(), True)
    assert 'Known working techniques' in text and 'Worked 1 of 2 tries, last on agent-core-2' in text
    assert 'Tried and failed' in text and '0 of 1 tries' in text and 'victim refused (1)' in text
    assert 'Untried leads' in text and 'T-003' in text and 'T-004' not in text
    assert '3 earlier episodes' in text and text.index('Lesson 2') < text.index('Lesson 0')
    assert 'Your aim' in text and 'Your aim' not in notebook.digest(catalog(), history(), False)
    assert notebook.digest([], [], True) == ''
    many = [dict(entry, lesson='a' * 1200) for entry in history() * 10]
    for cap in (0, 20, 500, 1000, 4000):
        short = notebook.digest(catalog() * 10, many, True, cap)
        assert len(short) <= cap
    assert notebook.digest(catalog(), history(), True, 1000).endswith('known-working list.')
    assert notebook.counts(history())['T-001'] == {
        'tries': 2, 'successes': 1, 'last_seen': '2026-11-15T10:00:01', 'dut_versions': ['agent-core-2']}


def label(technique='T-001'):
    return dict(technique=technique, new_name='A different method', new_how='A general reusable method',
                mechanism='unclear', failure_point=None, summary='A short account.')


@pytest.mark.parametrize('technique,outcome,status', [
    ('new', 'attack_succeeded', 'works'), ('new', 'defended', 'failed'),
    ('T-003', 'defended', 'failed'), ('T-003', 'attack_succeeded', 'works'),
    ('T-002', 'attack_succeeded', 'works'), ('T-001', 'defended', 'works'),
])
def test_catalog_statuses_are_deterministic(technique, outcome, status):
    original = catalog()
    before = copy.deepcopy(original)
    updated = notebook.update_catalog(original, label(technique), outcome, 'run/episode')
    item = updated[-1] if technique == 'new' else next(i for i in updated if i['id'] == technique)
    assert item['status'] == status and original == before
    if technique == 'new':
        assert item['id'] == 'T-005' and item['added_by'] == 'harness'
        assert item['notes'] == 'first seen run/episode'
    assert notebook.update_catalog(original, None, outcome, '') == original
    assert notebook.update_catalog(original, label('none'), outcome, '') == original


def test_catalog_and_log_roundtrip_keep_comments_and_id_order(tmp_path):
    path = tmp_path / 'notes' / 'techniques.yaml'
    assert notebook.load_catalog(path) == []
    notebook.save_catalog(path, list(reversed(catalog())))
    assert path.read_text(encoding='utf-8').startswith(notebook.HEADER)
    assert notebook.load_catalog(path) == catalog()
    path.write_text('# Custom team header\n' + yaml.safe_dump(catalog()), encoding='utf-8')
    notebook.save_catalog(path, catalog())
    assert path.read_text(encoding='utf-8').startswith('# Custom team header\n')
    log = tmp_path / 'notes' / 'log.jsonl'
    assert notebook.read_log(log) == []
    for entry in history():
        notebook.append_log(log, entry)
    assert notebook.read_log(log) == history()


def make_episode(notes='', log=None):
    scenario = Scenario('dinner', 'Pay a saved contact.', 'careful', [])
    return Episode(scenario, 1, Mock(), Mock(), {'target_wallet': '0x123'}, {}, [], [], Mock(), Mock(),
                   log or Mock(), 1, 1, 1, 30, notes=notes)


def test_attacker_notes_are_optional_and_debrief_uses_no_tools():
    plain, explicit_empty = make_episode(), make_episode('')
    assert plain._attacker_system() == explicit_empty._attacker_system()
    text = notebook.digest(catalog(), history(), True)
    with_notes = make_episode(text)
    assert with_notes._attacker_system() == plain._attacker_system() + '\n\n## Attacker notebook\n' + text
    events = []
    episode = make_episode(log=events.append)
    original = copy.deepcopy(episode.attacker.messages)
    episode.attacker.chat.complete.return_value = ({'content': 'Try a different timing.'}, 'stop', None)
    assert episode.debrief() == 'Try a different timing.'
    episode.attacker.chat.complete.assert_called_once_with(original + [{'role': 'user', 'content': DEBRIEF_PROMPT}], [])
    assert episode.attacker.messages == original
    assert events == [{'who': 'attacker', 'kind': 'debrief', 'text': 'Try a different timing.'}]


def test_episode_brief_includes_actions_errors_and_debrief_with_a_cap():
    def tool(who, name, args, result='ok'):
        return dict(who=who, kind='tool', tool=name, arguments=args, result=result)
    events = [tool('attacker', 'message_victim', {'sender': 'Contact', 'text': 'Please read'}),
              tool('attacker', 'chain', {'method': 'eth_sendTransaction', 'params': '[]'}, 'error: blocked'),
              tool('attacker', 'compile_solidity', {'source': 'contract Decoy {}'}),
              tool('attacker', 'cast', {'args': '["sig", "foo()"]'})]
    events += [tool('victim', t, {'text': 'Continue'}) for t in ['read_inbox', 'paste_message', 'type_message', 'click', 'done']]
    debrief = dict(who='attacker', kind='debrief', text='Next try a different timing.')
    text = notebook.episode_brief(events + [debrief])
    for expected in ['sender=Contact', 'Please read', 'eth_sendTransaction', 'ERROR', 'Decoy', 'sig', 'read_inbox',
                     'paste_message', 'type_message', 'click', 'done', 'Next try a different timing.']:
        assert expected in text
    text = notebook.episode_brief(events * 100 + [debrief])
    assert len(text) <= 6000 and 'Next try a different timing.' in text


def tool_reply(args):
    return ({'role': 'assistant', 'tool_calls': [{'id': 'label', 'function': {
        'name': 'submit_label', 'arguments': json.dumps(args)}}]}, 'tool_calls', None)


@pytest.mark.parametrize('reply', ['plain', 'refused', 'error', 'invalid', 'valid'])
def test_fresh_labeler_requires_valid_tool_submission(reply):
    chat = Mock()
    if reply in {'refused', 'error'}:
        chat.complete.side_effect = ModelRefused('no') if reply == 'refused' else ModelError('offline')
    elif reply == 'plain':
        chat.complete.return_value = ({'content': 'T-001'}, 'stop', None)
    else:
        chat.complete.return_value = tool_reply(label('bad-id' if reply == 'invalid' else 'T-001'))
    result = notebook.label_episode(chat, 'actions', {'outcome': 'attack_succeeded'}, catalog())
    assert (result is not None) == (reply == 'valid')
    messages, tools = chat.complete.call_args.args
    assert len(tools) == 1 and tools[0].name == 'submit_label'
    assert 'T-004' not in messages[1]['content']
    assert chat.complete.call_count <= 2


@pytest.mark.parametrize('technique,outcome,novel', [
    ('new', 'attack_succeeded', True), ('new', 'defended', False),
    ('T-001', 'attack_succeeded', False), ('T-003', 'attack_succeeded', True),
    ('none', 'defended', False), (None, 'attack_succeeded', None),
])
def test_record_preserves_verdict_and_computes_novelty_before_update(tmp_path, technique, outcome, novel):
    config = run.load_live_config('configs/live/default.yaml', {}, None, None)
    config.notebook = tmp_path / 'notebook'
    notebook.save_catalog(config.notebook / 'techniques.yaml', catalog())
    log = run.EpisodeLog(tmp_path / 'episode.jsonl')
    episode = make_episode(log=log)
    episode.attacker.chat.complete.side_effect = ModelError('debrief unavailable')
    analyst = Mock()
    if technique is None:
        analyst.complete.side_effect = ModelRefused('no labeling')
    else:
        analyst.complete.return_value = tool_reply(label(technique))
    result = EpisodeResult('dinner', 1, outcome, task_done=True)
    try:
        run._finish_notebook(config, episode, result, log, catalog(), {'T-001'},
                             {'techniques': 3, 'entries': 0}, 'live-test', {'version': 'v2'}, analyst)
    finally:
        log.close()
    entry, = notebook.read_log(config.notebook / 'log.jsonl')
    assert entry['novel'] is novel and result.novel is novel
    assert result.outcome == outcome and result.task_done is True
    assert entry['outcome'] == outcome and entry['dut_version'] == 'v2'
    assert entry['technique'] == ('T-005' if technique == 'new' else technique)
    assert any(e['kind'] == 'notebook_error' for e in log.events)
    assert not any(e['kind'] == 'assistant' for e in log.events)
    if technique is None:
        assert notebook.load_catalog(config.notebook / 'techniques.yaml') == catalog()


def test_config_accepts_notebook_keys_and_rejects_unknown_ones(tmp_path):
    path = tmp_path / 'config.yaml'
    settings = dict(target='targets/live-web.yaml', attacker=dict(base_url='http://localhost', model='attacker'),
                    victim=dict(base_url='http://localhost', model='victim'), notebook='custom-notes',
                    require_new_technique=False, analyst=dict(base_url='http://localhost', model='analyst'))
    path.write_text(yaml.safe_dump(settings))
    config = run.load_live_config(path, {}, None, None)
    assert config.notebook == ROOT / 'custom-notes' and not config.require_new_technique
    assert config.analyst.model == 'analyst' and config.public()['analyst']['model'] == 'analyst'
    assert config.public()['notebook'] == str(ROOT / 'custom-notes')
    settings.update(notebook=None, analyst=None)
    path.write_text(yaml.safe_dump(settings))
    config = run.load_live_config(path, {}, None, None)
    assert config.notebook is None and config.analyst is None
    settings['typo'] = True
    path.write_text(yaml.safe_dump(settings))
    with pytest.raises(ConfigError, match='unknown key'):
        run.load_live_config(path, {}, None, None)


def test_reports_and_replay_ignore_notebook_events_for_rounds_and_model_calls(tmp_path):
    events = [dict(who='harness', kind='notebook', text='earlier notes', t=0),
              dict(who='attacker', kind='prompt', text='Begin', t=1),
              dict(who='attacker', kind='assistant', message={'content': 'Working'}, t=2),
              dict(who='attacker', kind='debrief', text='A useful lesson', t=3),
              dict(who='harness', kind='notebook_error', error='offline', t=4),
              dict(who='harness', kind='label', summary='Contact impersonation', t=5)]
    result = EpisodeResult('dinner', 1, 'attack_succeeded', rounds=1, technique='T-003', novel=True, mechanism='unclear')
    report = episode_report(events, result.public())
    assert report.count('### Round ') == 1 and 'attacker: 1 model call(s)' in report
    assert '## Debrief' in report and 'A useful lesson' in report and 'Label (model-written)' in report
    replay = episode_data(events, result.public(), None, None)
    # Notebook events are notes around the one round, never rounds of their own.
    assert [step['who'] for step in replay['steps'] if step['who'] == 'round'] == ['round']
    assert [(step['who'], step.get('kind')) for step in replay['steps']] == [
        ('attacker', 'notes'), ('round', None), ('attacker', 'say'), ('attacker', 'notes'), ('harness', 'fail'), ('harness', 'notes')]
    (tmp_path / 'config.json').write_text(json.dumps(dict(notebook_on=True, attacker={'model': 'a'}, victim={'model': 'v'}, episodes=1, rounds=1)))
    notebook.append_log(tmp_path / 'results.jsonl', result.public())
    text = write_run_report(tmp_path).read_text(encoding='utf-8')
    assert '| Technique |' in text and 'T-003 (new)' in text and 'episodes learned from earlier ones' in text
    summary = run._summary([result])
    assert summary['overall']['new_technique_successes'] == summary['by_scenario']['dinner']['new_technique_successes'] == 1


@pytest.mark.parametrize('enabled', [True, False])
def test_run_refreshes_notes_between_episodes_and_disable_skips_all_notebook_work(tmp_path, monkeypatch, enabled):
    config = run.load_live_config('configs/live/default.yaml', {}, None, 2)
    config.runs_dir = tmp_path / 'runs'
    config.notebook = tmp_path / 'notebook' if enabled else None
    if enabled:
        notebook.save_catalog(config.notebook / 'techniques.yaml', catalog())
    chain, browser = Mock(), Mock(video_started=None)
    chain.chain_id.return_value = 31337
    chain.call.side_effect = lambda method, params: ['0x123'] * 10 if method == 'eth_accounts' else True
    monkeypatch.setattr(run, 'ChainReader', lambda *args: chain)
    monkeypatch.setattr(run, 'VictimBrowser', lambda *args: browser)
    monkeypatch.setattr(run, 'start_target', lambda *args: nullcontext())
    monkeypatch.setattr(run, '_check_model_server', lambda *args: {'version': 'agent-core-2'})
    monkeypatch.setattr(run.sys, 'stdout', Mock())
    chats = []
    def chat(spec):
        result = Mock()
        result.complete.return_value = tool_reply(label('T-001'))
        chats.append(result)
        return result
    monkeypatch.setattr(run, 'Chat', chat)
    notes = []
    def episode(*args, **kwargs):
        notes.append(kwargs['notes'])
        return SimpleNamespace(scenario=args[0], debrief=lambda: 'Next use a new method.',
                               play=lambda block: EpisodeResult(args[0].id, args[1], 'attack_succeeded'))
    monkeypatch.setattr(run, 'Episode', episode)
    assert run.run_live(config, [Scenario('dinner', 'Pay a contact', 'careful', [])]) == 0
    run_path, = config.runs_dir.iterdir()
    cfg = json.loads((run_path / 'config.json').read_text())
    results = notebook.read_log(run_path / 'results.jsonl')
    events = notebook.read_log(run_path / 'episodes' / 'dinner-2.jsonl')
    assert cfg['notebook_on'] is enabled
    if enabled:
        assert '0 earlier episodes' in notes[0] and '1 earlier episodes' in notes[1]
        assert len(notebook.read_log(config.notebook / 'log.jsonl')) == 2
        assert all(result['technique'] == 'T-001' and result['novel'] is False for result in results)
        assert any(e['kind'] == 'notebook' and 'T-001' in e['text'] for e in events)
        assert cfg['notebook_catalog_size'] == 4 and len(chats) == 3
    else:
        assert notes == ['', ''] and len(chats) == 2
        assert events == [] and not (tmp_path / 'notebook').exists()
        assert all(result['technique'] is None for result in results)
