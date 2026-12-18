//! Optional local wall-clock labels. Only materialized rows format their timestamps.
use opencode_kit::model::{self, Message, Part, Transcript};
use rune::{El, LocalTime, text};

use super::{RowContent, RowSpec, TurnRowKind};
use crate::TimelineHost;
use crate::palette::Pal;

const WIDTH: f32 = 144.0;
const GAP: f32 = 12.0;
const HEIGHT: f32 = 20.0;

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub(super) enum Placement {
    Off,
    Above,
    Gutter,
}

#[derive(Clone, Copy, Hash)]
pub(super) struct Label {
    ms: i64,
    placement: Placement,
}

impl Placement {
    pub(super) fn read<S: TimelineHost>(s: &S, scroll: &str) -> Self {
        if !s.show_timeline_timestamps() {
            return Self::Off;
        }
        let fits =
            |rect: [f32; 4]| rect[2] >= crate::style::content_w() + 2.0 * (WIDTH + GAP + 4.0);
        if rune::memo::layout_with("timeline", fits)
            .or_else(|| rune::memo::layout_with(s.timeline_frame().unwrap_or(scroll), fits))
            .unwrap_or(false)
        {
            Self::Gutter
        } else {
            Self::Above
        }
    }

    pub(super) fn label(self, t: &Transcript, r: &RowSpec) -> Option<Label> {
        if self == Self::Off {
            return None;
        }
        // Tables that bleed outside the reading column can use both margins.
        let placement = if self == Self::Gutter
            && let RowContent::TurnText { message, part, .. } = &r.content
            && opencode_ui::readability::table_width()
                != opencode_ui::readability::TableWidth::Column
            && let Some(Message::Assistant(a)) = t.messages.get(*message)
            && let Some(Part::Text { text }) = a.parts.get(*part)
            && super::row_height::text_scan_prose(
                a.part_gen(*part),
                t.text_append_proof(*message, *part),
                text,
                false,
            )
            .has(super::row_height::FLAG_PIPE)
            && text.with_str(super::group_hash::may_have_table)
        {
            Self::Above
        } else {
            self
        };
        Some(Label {
            ms: time(t, r).filter(|&ms| ms > 0)?,
            placement,
        })
    }

    pub(super) fn extra_height(self, t: &Transcript, r: &RowSpec) -> f32 {
        if self
            .label(t, r)
            .is_some_and(|label| label.placement == Self::Above)
        {
            HEIGHT
        } else {
            0.0
        }
    }
}

fn time(t: &Transcript, r: &RowSpec) -> Option<i64> {
    let (index, part) = match &r.content {
        RowContent::User { message, .. } => {
            let Message::User { id, .. } = t.messages.get(*message)? else {
                return None;
            };
            return opencode_kit::mention::user_created(id)
                .filter(|&ms| ms > 0)
                .or_else(|| model::user_created(id));
        }
        RowContent::TurnText { message, part, .. } => (*message, Some(*part)),
        RowContent::Turn { start, detail, .. } => {
            let loc = match &detail.kind {
                TurnRowKind::Group { group, .. } => group.first(),
                TurnRowKind::Calls { group, .. }
                | TurnRowKind::Thought { group, .. }
                | TurnRowKind::Events { group } => group.first(),
                TurnRowKind::Subagent { loc }
                | TurnRowKind::Question { loc }
                | TurnRowKind::Secret { loc } => Some(loc),
                TurnRowKind::Fallback { .. } => None,
            };
            loc.map_or((*start, None), |loc| {
                (*start + loc.entry as usize, Some(loc.part as usize))
            })
        }
        _ => return None,
    };
    let owner = match t.messages.get(index)? {
        Message::Assistant(a) => a,
        Message::Note { step, .. } => step.as_ref(),
        _ => return None,
    };
    let recorded = match part.and_then(|i| owner.parts.get(i)) {
        Some(Part::Reasoning { started, .. }) => Some(*started),
        Some(Part::Tool(tool)) => tool.payload.summary().ran(),
        Some(Part::Text { .. }) => owner.first_token.get(),
        None => None,
    };
    recorded.filter(|&ms| ms > 0).or(Some(owner.created))
}

pub(super) fn decorate(label: Option<Label>, p: &Pal, body: El) -> El {
    let Some(label) = label else { return body };
    let at = LocalTime::at(label.ms);
    let date = match opencode_i18n::locale().id().split('-').next() {
        Some("zh" | "ja" | "ko") => format!("{:04}/{:02}/{:02}", at.year, at.month, at.day),
        Some("en") => format!("{:02}/{:02}/{:04}", at.month, at.day, at.year),
        _ => format!("{:02}/{:02}/{:04}", at.day, at.month, at.year),
    };
    let stamp = text(format!(
        "\u{2066}{date} {:02}:{:02}:{:02}\u{2069}",
        at.hour, at.minute, at.second
    ))
    .font(super::META)
    .color(p.muted)
    .inert()
    .h(HEIGHT);
    if label.placement == Placement::Above {
        // The growth stack reads streaming, folding and settlement callbacks from this root.
        let mut row = body;
        row.children.insert(0, stamp);
        return row;
    }
    let edge = Some(-WIDTH - GAP);
    let rtl = opencode_i18n::direction() == opencode_i18n::Direction::Rtl;
    let (left, right) = if rtl { (None, edge) } else { (edge, None) };
    body.child(stamp.w(WIDTH).pin(left, Some(0.0), right, None))
}
