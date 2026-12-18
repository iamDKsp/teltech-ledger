import React, { useState, useEffect } from 'react';
import { Target, Plus, ChevronDown, CheckCircle, TrendingUp, Trash2, Edit3, Calendar } from 'lucide-react';
import { API } from '../lib/api';
import { MotionButton, MotionCollapse } from '../components/motion';
import { SkeletonCrossfade, GoalOkrCardSkeleton } from '../components/skeletons';
import { useViewport } from '../hooks/use-mobile';
import { ResponsiveSheet } from '../components/mobile/ResponsiveSheet';

interface Goal {
  id: string;
  title: string;
  description?: string | null;
  type: 'objective' | 'key_result';
  parentId?: string | null;
  targetValue: number;
  currentValue: number;
  unit: string;
  status: string;
  startDate?: string;
  endDate?: string;
  keyResults?: Goal[];
}

const inputStyle: React.CSSProperties = {
  width: '100%',
  padding: '10px 12px',
  minHeight: 42,
  borderRadius: 8,
  background: '#121215',
  border: '1px solid rgba(255,255,255,0.08)',
  color: '#f0f0f0',
  fontSize: 13,
  outline: 'none',
  boxSizing: 'border-box',
  fontFamily: 'inherit',
};

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 11,
  fontWeight: 600,
  color: '#888',
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
  marginBottom: 6,
};

const btnPrimary: React.CSSProperties = {
  padding: '10px 16px',
  minHeight: 44,
  borderRadius: 8,
  background: '#7C5AC2',
  border: 'none',
  color: '#fff',
  fontSize: 13,
  fontWeight: 600,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  transition: 'background 0.2s',
  fontFamily: 'inherit',
};

const btnSecondary: React.CSSProperties = {
  padding: '10px 16px',
  minHeight: 44,
  borderRadius: 8,
  background: 'rgba(255,255,255,0.06)',
  border: '1px solid rgba(255,255,255,0.08)',
  color: '#ccc',
  fontSize: 13,
  cursor: 'pointer',
  transition: 'all 0.2s',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontFamily: 'inherit',
};

function Modal({ title, onClose, onSubmit, footer, children }: {
  title: string;
  onClose: () => void;
  onSubmit?: (e: React.FormEvent) => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <ResponsiveSheet
      open
      onClose={onClose}
      title={title}
      desktopWidth={480}
      layer="modal"
      onSubmit={onSubmit}
      footer={footer}
    >
      {children}
    </ResponsiveSheet>
  );
}

export const MetasPage: React.FC = () => {
  const { isMobile } = useViewport();
  const [goals, setGoals] = useState<Goal[]>([]);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // Modals state
  const [modalType, setModalType] = useState<'create_objective' | 'create_kr' | 'edit_kr' | 'delete' | null>(null);
  const [selectedObjective, setSelectedObjective] = useState<Goal | null>(null);
  const [selectedGoal, setSelectedGoal] = useState<Goal | null>(null);
  const [formLoading, setFormLoading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deletePassword, setDeletePassword] = useState('');

  // Form fields
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [targetValue, setTargetValue] = useState(100);
  const [currentValue, setCurrentValue] = useState(0);
  const [unit, setUnit] = useState('%');
  const [endDate, setEndDate] = useState('');
  const [status, setStatus] = useState('active');

  useEffect(() => {
    fetchGoals();
  }, []);

  const fetchGoals = async () => {
    try {
      const response = await API.get('/api/goals');
      const list = Array.isArray(response) ? response : [];
      setGoals(list);
      // Auto-expand all objectives by default
      const defaultExpanded: Record<string, boolean> = {};
      list.forEach((g: Goal) => {
        defaultExpanded[g.id] = true;
      });
      setExpanded(prev => ({ ...defaultExpanded, ...prev }));
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpanded(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const calcProgress = (current: number, target: number) => {
    if (target === 0) return 0;
    return Math.min(100, Math.round((current / target) * 100));
  };

  const getObjectiveProgress = (krList: Goal[] = []) => {
    if (krList.length === 0) return 0;
    const sum = krList.reduce((acc, kr) => acc + calcProgress(kr.currentValue, kr.targetValue), 0);
    return Math.round(sum / krList.length);
  };

  const closeModal = () => {
    setModalType(null);
    setSelectedObjective(null);
    setSelectedGoal(null);
    setFormError(null);
    setDeletePassword('');
  };

  const openCreateObjective = () => {
    setTitle('');
    setDescription('');
    setEndDate('');
    setFormError(null);
    setModalType('create_objective');
  };

  const openCreateKR = (objective: Goal) => {
    setSelectedObjective(objective);
    setTitle('');
    setDescription('');
    setCurrentValue(0);
    setTargetValue(100);
    setUnit('%');
    setFormError(null);
    setModalType('create_kr');
  };

  const openEditKR = (kr: Goal) => {
    setSelectedGoal(kr);
    setTitle(kr.title);
    setCurrentValue(kr.currentValue);
    setTargetValue(kr.targetValue);
    setUnit(kr.unit || '%');
    setStatus(kr.status || 'active');
    setFormError(null);
    setModalType('edit_kr');
  };

  const openDelete = (goal: Goal) => {
    setSelectedGoal(goal);
    setFormError(null);
    setDeletePassword('');
    setModalType('delete');
  };

  const handleSaveObjective = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setFormError('Informe o título do objetivo');
      return;
    }
    setFormLoading(true);
    setFormError(null);
    try {
      await API.post('/api/goals', {
        title: title.trim(),
        description: description.trim() || undefined,
        type: 'objective',
        endDate: endDate ? new Date(endDate).toISOString() : undefined,
      });
      await fetchGoals();
      closeModal();
    } catch (err: any) {
      setFormError(err.message || 'Erro ao criar objetivo');
    } finally {
      setFormLoading(false);
    }
  };

  const handleSaveKR = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedObjective) return;
    if (!title.trim()) {
      setFormError('Informe a descrição do resultado-chave');
      return;
    }
    setFormLoading(true);
    setFormError(null);
    try {
      await API.post('/api/goals', {
        title: title.trim(),
        type: 'key_result',
        parentId: selectedObjective.id,
        currentValue: Number(currentValue) || 0,
        targetValue: Number(targetValue) || 1,
        unit: unit.trim() || '%',
      });
      await fetchGoals();
      closeModal();
    } catch (err: any) {
      setFormError(err.message || 'Erro ao adicionar Key Result');
    } finally {
      setFormLoading(false);
    }
  };

  const handleUpdateKR = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedGoal) return;
    setFormLoading(true);
    setFormError(null);
    try {
      await API.put(`/api/goals/${selectedGoal.id}`, {
        title: title.trim(),
        currentValue: Number(currentValue) || 0,
        targetValue: Number(targetValue) || 1,
        unit: unit.trim() || '%',
        status,
      });
      await fetchGoals();
      closeModal();
    } catch (err: any) {
      setFormError(err.message || 'Erro ao atualizar Key Result');
    } finally {
      setFormLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedGoal) return;
    if (deletePassword.trim() !== '1234') {
      setFormError('Senha incorreta! Digite 1234 para autorizar a exclusão.');
      return;
    }
    setFormLoading(true);
    setFormError(null);
    try {
      await API.delete(`/api/goals/${selectedGoal.id}`);
      await fetchGoals();
      closeModal();
    } catch (err: any) {
      setFormError(err.message || 'Erro ao excluir');
    } finally {
      setFormLoading(false);
    }
  };

  return (
    <div className="ios-scroll-y" style={{ width: '100%', boxSizing: 'border-box', color: '#fafafa', fontFamily: "'Inter', sans-serif" }}>
      <div style={{ maxWidth: '1200px', margin: '0 auto', padding: isMobile ? '14px calc(14px + var(--sar)) 28px calc(14px + var(--sal))' : '28px 32px', boxSizing: 'border-box' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: isMobile ? 'stretch' : 'center', flexDirection: isMobile ? 'column' : 'row', flexWrap: 'wrap', gap: 14, marginBottom: isMobile ? 20 : 32 }}>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ fontSize: isMobile ? 22 : 26, fontWeight: 700, margin: '0 0 6px 0', display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ width: isMobile ? 36 : 40, height: isMobile ? 36 : 40, borderRadius: 10, background: 'rgba(124, 90, 194, 0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              <Target style={{ color: '#7C5AC2' }} size={isMobile ? 20 : 24} />
            </div>
            Metas & OKRs
          </h1>
          <p style={{ margin: 0, color: '#a1a1aa', fontSize: isMobile ? 13 : 14 }}>Acompanhe os objetivos estratégicos e resultados-chave do negócio.</p>
        </div>
        <button
          type="button"
          className="ios-tap"
          onClick={openCreateObjective}
          style={{
            backgroundColor: '#7C5AC2',
            color: '#fff',
            border: 'none',
            borderRadius: '10px',
            minHeight: 44,
            padding: '10px 18px',
            fontSize: '14px',
            fontWeight: 600,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '8px',
            transition: 'background 0.2s',
            boxShadow: '0 4px 14px rgba(124, 90, 194, 0.35)',
            alignSelf: isMobile ? 'stretch' : 'center',
          }}
          onMouseOver={(e) => { if (!isMobile) e.currentTarget.style.backgroundColor = '#6A4CA8'; }}
          onMouseOut={(e) => { if (!isMobile) e.currentTarget.style.backgroundColor = '#7C5AC2'; }}
        >
          <Plus size={18} />
          Nova Meta
        </button>
      </div>

      {/* Content */}
      <SkeletonCrossfade isLoading={loading} skeleton={<GoalOkrCardSkeleton count={3} />}>
      {goals.length === 0 ? (
        <div style={{ textAlign: 'center', padding: isMobile ? '36px 20px' : '60px', backgroundColor: '#161618', borderRadius: '14px', border: '1px dashed rgba(255,255,255,0.1)' }}>
          <Target size={44} style={{ color: '#7C5AC2', opacity: 0.6, marginBottom: '16px' }} />
          <h3 style={{ margin: '0 0 8px 0', fontSize: '18px', fontWeight: 600 }}>Nenhum OKR definido ainda</h3>
          <p style={{ margin: '0 0 20px 0', color: '#a1a1aa', fontSize: '14px' }}>Crie seu primeiro objetivo estratégico e alinhe resultados-chave mensuráveis.</p>
          <button type="button" onClick={openCreateObjective} style={{ ...btnPrimary, margin: '0 auto' }}>
            <Plus size={16} /> Criar Primeiro Objetivo
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? 14 : 18 }}>
          {goals.map(obj => {
            const isExpanded = !!expanded[obj.id];
            const progress = getObjectiveProgress(obj.keyResults);

            return (
              <div key={obj.id} style={{ backgroundColor: '#17171a', borderRadius: '14px', border: '1px solid rgba(255,255,255,0.07)', overflow: 'hidden' }}>
                {/* Objective Header */}
                <div
                  style={{
                    padding: isMobile ? '14px' : '20px 24px',
                    display: 'flex',
                    flexDirection: isMobile ? 'column' : 'row',
                    alignItems: isMobile ? 'stretch' : 'center',
                    gap: isMobile ? 12 : 0,
                    cursor: 'pointer',
                    transition: 'background 0.2s',
                  }}
                  onClick={() => toggleExpand(obj.id)}
                  onMouseOver={(e) => { if (!isMobile) e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.02)'; }}
                  onMouseOut={(e) => { if (!isMobile) e.currentTarget.style.backgroundColor = 'transparent'; }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: isMobile ? 10 : 16, flex: 1, minWidth: 0 }}>
                    <div style={{ color: '#888', marginTop: 2, flexShrink: 0 }}>
                      <ChevronDown size={20} style={{ transition: 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1)', transform: isExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }} />
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '6px' }}>
                        <span style={{ backgroundColor: 'rgba(124, 90, 194, 0.15)', color: '#a78bfa', padding: '3px 8px', borderRadius: '4px', fontSize: '10.5px', fontWeight: 700, letterSpacing: '0.05em', flexShrink: 0 }}>
                          OBJETIVO
                        </span>
                        <h3 style={{ margin: 0, fontSize: isMobile ? 15 : 16, fontWeight: 600, color: '#f5f5f5', overflowWrap: 'anywhere' }}>{obj.title}</h3>
                      </div>
                      {obj.description && (
                        <p style={{ margin: '0 0 6px 0', fontSize: '13px', color: '#888', lineHeight: 1.45, overflowWrap: 'anywhere' }}>{obj.description}</p>
                      )}
                      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '12px', fontSize: '12px', color: '#71717a' }}>
                        {obj.endDate && (
                          <span className="tabular-nums" style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                            <Calendar size={13} />
                            Prazo: {new Date(obj.endDate).toLocaleDateString('pt-BR')}
                          </span>
                        )}
                        <span className="tabular-nums">{(obj.keyResults?.length || 0)} resultado(s)-chave</span>
                      </div>
                    </div>
                  </div>

                  {/* Progress Bar & Actions */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: isMobile ? 12 : 20,
                      marginLeft: isMobile ? 0 : 24,
                      paddingTop: isMobile ? 10 : 0,
                      borderTop: isMobile ? '1px solid rgba(255,255,255,0.05)' : 'none',
                      flexShrink: 0,
                    }}
                    onClick={e => e.stopPropagation()}
                  >
                    <div style={{ flex: isMobile ? 1 : 'none', width: isMobile ? 'auto' : '160px', minWidth: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '13px' }}>
                        <span style={{ color: '#888' }}>Progresso</span>
                        <span className="tabular-nums" style={{ fontWeight: 600, color: progress === 100 ? '#10B981' : '#a78bfa' }}>{progress}%</span>
                      </div>
                      <div style={{ height: '6px', backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: '3px', overflow: 'hidden' }}>
                        <div className="progress-bar-gpu" style={{ height: '100%', width: '100%', backgroundColor: progress === 100 ? '#10B981' : '#7C5AC2', transform: `scaleX(${Math.max(0, Math.min(1, progress / 100))})` }} />
                      </div>
                    </div>

                    <button
                      type="button"
                      className="ios-tap"
                      onClick={() => openDelete(obj)}
                      title="Excluir Objetivo"
                      aria-label="Excluir objetivo"
                      style={{
                        background: isMobile ? 'rgba(239,68,68,0.08)' : 'transparent',
                        border: isMobile ? '1px solid rgba(239,68,68,0.2)' : 'none',
                        color: isMobile ? '#f87171' : '#666',
                        cursor: 'pointer',
                        width: isMobile ? 42 : 32,
                        height: isMobile ? 42 : 32,
                        borderRadius: 8,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                      onMouseEnter={e => { if (!isMobile) e.currentTarget.style.color = '#ef4444'; }}
                      onMouseLeave={e => { if (!isMobile) e.currentTarget.style.color = '#666'; }}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>

                {/* Key Results — GPU-friendly CSS Grid collapse (sem reflow de height) */}
                <MotionCollapse open={isExpanded}>
                  <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)', padding: isMobile ? '14px' : '18px 24px 20px 52px', backgroundColor: '#131316' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: '14px' }}>
                      <h4 className="tabular-nums" style={{ margin: 0, fontSize: '12px', color: '#71717a', textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600 }}>
                        Resultados-Chave ({(obj.keyResults?.length || 0)})
                      </h4>
                      <button
                        type="button"
                        className="btn-tactile"
                        onClick={() => openCreateKR(obj)}
                        style={{
                          background: 'rgba(124, 90, 194, 0.12)', border: '1px solid rgba(124, 90, 194, 0.25)',
                          color: '#c4b5fd', minHeight: isMobile ? 40 : 32, padding: '6px 12px', borderRadius: '8px', fontSize: '12px', fontWeight: 600, cursor: 'pointer',
                          display: 'flex', alignItems: 'center', gap: '6px'
                        }}
                        onMouseEnter={e => { if (!isMobile) e.currentTarget.style.background = 'rgba(124, 90, 194, 0.2)'; }}
                        onMouseLeave={e => { if (!isMobile) e.currentTarget.style.background = 'rgba(124, 90, 194, 0.12)'; }}
                      >
                        <Plus size={14} /> Adicionar KR
                      </button>
                    </div>

                    {(!obj.keyResults || obj.keyResults.length === 0) ? (
                      <div style={{ padding: '16px', background: 'rgba(255,255,255,0.02)', borderRadius: 8, border: '1px dashed rgba(255,255,255,0.06)', fontSize: 13, color: '#777', textAlign: 'center' }}>
                        Nenhum resultado-chave cadastrado para este objetivo.
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        {obj.keyResults.map(kr => {
                          const krProgress = calcProgress(kr.currentValue, kr.targetValue);
                          return (
                            <div
                              key={kr.id}
                              style={{
                                display: 'flex',
                                flexDirection: isMobile ? 'column' : 'row',
                                alignItems: isMobile ? 'stretch' : 'center',
                                gap: isMobile ? 10 : 0,
                                backgroundColor: '#1a1a1e',
                                padding: isMobile ? '12px 14px' : '12px 18px',
                                borderRadius: '10px',
                                border: '1px solid rgba(255,255,255,0.06)',
                                transition: 'border-color 0.2s',
                              }}
                            >
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', marginBottom: '4px' }}>
                                  <span style={{ flexShrink: 0, marginTop: 2 }}>
                                    {krProgress === 100 ? <CheckCircle size={16} color="#10B981" /> : <TrendingUp size={16} color="#7C5AC2" />}
                                  </span>
                                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                                    <span style={{ fontSize: '14px', fontWeight: 500, color: '#f0f0f0', overflowWrap: 'anywhere' }}>{kr.title}</span>
                                    {kr.status === 'completed' && (
                                      <span style={{ fontSize: 10, background: 'rgba(16, 185, 129, 0.15)', color: '#10B981', padding: '2px 6px', borderRadius: 4, fontWeight: 600 }}>CONCLUÍDO</span>
                                    )}
                                  </div>
                                </div>
                                <div className="tabular-nums" style={{ fontSize: '12px', color: '#888', marginLeft: '24px' }}>
                                  Atual: <strong style={{ color: '#ddd' }}>{kr.currentValue} {kr.unit}</strong> / Meta: <strong style={{ color: '#ddd' }}>{kr.targetValue} {kr.unit}</strong>
                                </div>
                              </div>

                              <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 12 : 16 }}>
                                <div style={{ flex: isMobile ? 1 : 'none', width: isMobile ? 'auto' : '130px' }}>
                                  <div className="tabular-nums" style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '4px', fontSize: '12px', fontWeight: 600, color: krProgress === 100 ? '#10B981' : '#f0f0f0' }}>
                                    {krProgress}%
                                  </div>
                                  <div style={{ height: '6px', backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: '3px', overflow: 'hidden' }}>
                                    <div className="progress-bar-gpu" style={{ height: '100%', width: '100%', backgroundColor: krProgress === 100 ? '#10B981' : '#7C5AC2', transform: `scaleX(${Math.max(0, Math.min(1, krProgress / 100))})` }} />
                                  </div>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                                  <button
                                    type="button"
                                    className="btn-tactile"
                                    onClick={() => openEditKR(kr)}
                                    title="Editar Progresso"
                                    aria-label="Editar resultado-chave"
                                    style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', color: '#ccc', cursor: 'pointer', width: isMobile ? 42 : 32, height: isMobile ? 42 : 32, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                                    onMouseEnter={e => { if (!isMobile) { e.currentTarget.style.color = '#fff'; e.currentTarget.style.background = 'rgba(255,255,255,0.08)'; } }}
                                    onMouseLeave={e => { if (!isMobile) { e.currentTarget.style.color = '#ccc'; e.currentTarget.style.background = 'rgba(255,255,255,0.04)'; } }}
                                  >
                                    <Edit3 size={15} />
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-tactile"
                                    onClick={() => openDelete(kr)}
                                    title="Excluir KR"
                                    aria-label="Excluir resultado-chave"
                                    style={{ background: isMobile ? 'rgba(239,68,68,0.08)' : 'rgba(255,255,255,0.04)', border: `1px solid ${isMobile ? 'rgba(239,68,68,0.2)' : 'rgba(255,255,255,0.08)'}`, color: isMobile ? '#f87171' : '#aaa', cursor: 'pointer', width: isMobile ? 42 : 32, height: isMobile ? 42 : 32, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                                    onMouseEnter={e => { if (!isMobile) { e.currentTarget.style.color = '#ef4444'; e.currentTarget.style.borderColor = 'rgba(239,68,68,0.3)'; } }}
                                    onMouseLeave={e => { if (!isMobile) { e.currentTarget.style.color = '#aaa'; e.currentTarget.style.borderColor = 'rgba(255,255,255,0.08)'; } }}
                                  >
                                    <Trash2 size={15} />
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </MotionCollapse>
          </div>
            );
          })}
        </div>
      )}
      </SkeletonCrossfade>

      {/* ── Modals / Bottom Sheets ── */}
      {modalType === 'create_objective' && (
        <Modal
          title="Novo Objetivo Estratégico"
          onClose={closeModal}
          onSubmit={handleSaveObjective}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton type="submit" status={formLoading ? 'loading' : formError ? 'error' : 'idle'} loadingLabel="Salvando..." style={{ ...btnPrimary, flex: isMobile ? 1.4 : undefined }}>
                Criar Objetivo
              </MotionButton>
            </>
          }
        >
          {formError && (
            <div style={{ background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
              {formError}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <label style={labelStyle}>Título do Objetivo *</label>
              <input
                type="text"
                placeholder="Ex: Atingir sustentabilidade e tração no produto"
                value={title}
                onChange={e => setTitle(e.target.value)}
                style={inputStyle}
                autoFocus={!isMobile}
                required
              />
            </div>
            <div>
              <label style={labelStyle}>Descrição / Contexto (opcional)</label>
              <textarea
                placeholder="Explique o impacto ou direcionamento deste objetivo para a equipe..."
                value={description}
                onChange={e => setDescription(e.target.value)}
                rows={3}
                style={{ ...inputStyle, resize: 'vertical' }}
              />
            </div>
            <div>
              <label style={labelStyle}>Prazo Estimado (opcional)</label>
              <input
                type="date"
                value={endDate}
                onChange={e => setEndDate(e.target.value)}
                style={inputStyle}
              />
            </div>
          </div>
        </Modal>
      )}

      {/* ── Modal: Criar Key Result ── */}
      {modalType === 'create_kr' && selectedObjective && (
        <Modal
          title={`Adicionar KR — ${selectedObjective.title}`}
          onClose={closeModal}
          onSubmit={handleSaveKR}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton type="submit" status={formLoading ? 'loading' : formError ? 'error' : 'idle'} loadingLabel="Salvando..." style={{ ...btnPrimary, flex: isMobile ? 1.4 : undefined }}>
                Adicionar Resultado
              </MotionButton>
            </>
          }
        >
          {formError && (
            <div style={{ background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
              {formError}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <label style={labelStyle}>Descrição do Resultado-Chave *</label>
              <input
                type="text"
                placeholder="Ex: Obter 15 clientes pagantes recorrentes"
                value={title}
                onChange={e => setTitle(e.target.value)}
                style={inputStyle}
                autoFocus={!isMobile}
                required
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr 1fr', gap: 12 }}>
              <div>
                <label style={labelStyle}>Valor Atual</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={currentValue}
                  onChange={e => setCurrentValue(Number(e.target.value))}
                  style={inputStyle}
                />
              </div>
              <div>
                <label style={labelStyle}>Valor Alvo *</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={targetValue}
                  onChange={e => setTargetValue(Number(e.target.value))}
                  style={inputStyle}
                  required
                />
              </div>
              <div>
                <label style={labelStyle}>Unidade</label>
                <input
                  type="text"
                  placeholder="%, R$, un"
                  value={unit}
                  onChange={e => setUnit(e.target.value)}
                  style={inputStyle}
                />
              </div>
            </div>
          </div>
        </Modal>
      )}

      {/* ── Modal: Editar Key Result ── */}
      {modalType === 'edit_kr' && selectedGoal && (
        <Modal
          title="Atualizar Progresso do KR"
          onClose={closeModal}
          onSubmit={handleUpdateKR}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton type="submit" status={formLoading ? 'loading' : formError ? 'error' : 'idle'} loadingLabel="Salvando..." style={{ ...btnPrimary, flex: isMobile ? 1.4 : undefined }}>
                Salvar Alterações
              </MotionButton>
            </>
          }
        >
          {formError && (
            <div style={{ background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
              {formError}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <label style={labelStyle}>Título do KR</label>
              <input
                type="text"
                value={title}
                onChange={e => setTitle(e.target.value)}
                style={inputStyle}
                required
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr 1fr', gap: 12 }}>
              <div>
                <label style={labelStyle}>Valor Atual</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={currentValue}
                  onChange={e => setCurrentValue(Number(e.target.value))}
                  style={inputStyle}
                  autoFocus={!isMobile}
                />
              </div>
              <div>
                <label style={labelStyle}>Meta / Alvo</label>
                <input
                  type="number"
                  inputMode="decimal"
                  value={targetValue}
                  onChange={e => setTargetValue(Number(e.target.value))}
                  style={inputStyle}
                  required
                />
              </div>
              <div>
                <label style={labelStyle}>Unidade</label>
                <input
                  type="text"
                  value={unit}
                  onChange={e => setUnit(e.target.value)}
                  style={inputStyle}
                />
              </div>
            </div>
            <div>
              <label style={labelStyle}>Status</label>
              <div className="ios-select-wrap">
                <select
                  value={status}
                  onChange={e => setStatus(e.target.value)}
                  style={inputStyle}
                >
                  <option value="active">Em andamento (Ativo)</option>
                  <option value="completed">Concluído</option>
                  <option value="cancelled">Cancelado</option>
                </select>
              </div>
            </div>
          </div>
        </Modal>
      )}

      {/* ── Modal: Confirmação de Exclusão ── */}
      {modalType === 'delete' && selectedGoal && (
        <Modal
          title="Confirmar Exclusão"
          onClose={closeModal}
          footer={
            <>
              <button type="button" className="btn-tactile" onClick={closeModal} style={{ ...btnSecondary, flex: isMobile ? 1 : undefined }}>Cancelar</button>
              <MotionButton
                type="button"
                onClick={handleDelete}
                status={formLoading ? 'loading' : formError ? 'error' : 'idle'}
                loadingLabel="Excluindo..."
                style={{ ...btnPrimary, background: '#ef4444', flex: isMobile ? 1.4 : undefined }}
              >
                Sim, Excluir
              </MotionButton>
            </>
          }
        >
          {formError && (
            <div style={{ background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#ef4444', padding: '10px 14px', borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
              {formError}
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <p style={{ margin: 0, color: '#ccc', fontSize: 14, lineHeight: 1.5 }}>
              Tem certeza que deseja excluir <strong>{selectedGoal.title}</strong>?
              {selectedGoal.type === 'objective' && ' Todos os resultados-chave associados também serão excluídos.'}
            </p>
            <div style={{ marginTop: 4 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#ccc', marginBottom: 6 }}>
                Digite a senha para autorizar a exclusão (Senha: 1234):
              </label>
              <input
                type="password"
                inputMode="numeric"
                autoFocus={!isMobile}
                placeholder="Digite a senha (1234)"
                value={deletePassword}
                onChange={(e) => {
                  setDeletePassword(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleDelete();
                  }
                }}
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  padding: '10px 12px',
                  minHeight: 44,
                  borderRadius: 8,
                  background: '#18181b',
                  border: `1px solid ${formError ? '#ef4444' : 'rgba(255,255,255,0.15)'}`,
                  color: '#fafafa',
                  fontSize: isMobile ? 16 : 13,
                  outline: 'none',
                }}
              />
            </div>
          </div>
        </Modal>
      )}
      </div>
    </div>
  );
};

