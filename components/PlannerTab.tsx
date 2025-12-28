
import React, { useState, useMemo } from 'react';
import * as XLSX from 'https://esm.sh/xlsx';

interface ForecastInterval {
  hour: number;
  dayOfWeek: number;
  requiredAgents: number;
  avgCalls: number;
  avgAht: number;
  capacity?: number; // Additive for Scenario Planning
}

const PlannerTab: React.FC<{ queueId: string }> = () => {
  const [forecast, setForecast] = useState<ForecastInterval[] | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Scenario Planning States
  const [maxConcurrentInput, setMaxConcurrentInput] = useState<number>(20);
  const [viewMode, setViewMode] = useState<'staffing' | 'capacity'>('staffing');
  const [capacityApplied, setCapacityApplied] = useState(false);

  // STRICT UTILIZATION FACTOR (Utilization = Talk Time / Logged-in Time)
  const UTILIZATION_FACTOR = 0.75; // Represents ~90/10 Service Level buffer
  const AVAILABILITY_FACTOR = 0.875; // 7h productive / 8h shift (accounts for 1h break)

  /**
   * UTILIZATION-BASED WORKLOAD MODEL
   * Replaces Erlang-C for deterministic planning based on 75% occupancy.
   */
  const calculateRequiredAgents = (callsPerHour: number, aht: number): number => {
    if (callsPerHour <= 0 || aht <= 0) return 2; 

    // 1. Calculate the raw Erlang (Traffic Intensity)
    const intensity = (callsPerHour * aht) / 3600;

    // 2. Adjust for 75% target utilization (occupancy)
    // Required Agents Floor = Intensity / Target Utilization
    const agentsFloor = intensity / UTILIZATION_FACTOR;

    // 3. Adjust for Availability (8h shift with 1h break)
    // Headcount = agentsFloor / (7/8)
    const headcountWithBreaks = Math.ceil(agentsFloor / AVAILABILITY_FACTOR);

    // 4. Apply strict minimum floor of 2 agents
    return Math.max(headcountWithBreaks, 2);
  };

  /**
   * CAPACITY CALCULATION LOGIC (Scenario Planning)
   * Determining throughput limits based on 75% utilization.
   */
  const handleCalculateCapacity = () => {
    if (!forecast) return;

    // 1. Identify the peak interval (highest required agents) from existing planner
    const peakRequired = Math.max(...forecast.map(i => i.requiredAgents));

    // 2. Calculate scaling multiplier relative to user's max available agents
    const multiplier = maxConcurrentInput / peakRequired;

    // 3. Scale each interval and apply the 75% utilization capacity formula
    const updatedForecast = forecast.map(i => {
      // scaled_agents = ceiling(original_required_agents × multiplier)
      const scaledAgents = Math.ceil(i.requiredAgents * multiplier);
      
      /** 
       * MANDATORY CAPACITY FORMULA:
       * effective_busy_time_per_agent = 3600 × 0.75
       * max_calls_per_agent = effective_busy_time_per_agent / AHT_seconds
       * interval_call_capacity = max_calls_per_agent × agents_logged_in
       */
      const maxCallsPerAgent = (3600 * UTILIZATION_FACTOR) / i.avgAht;
      const maxCalls = i.avgAht > 0 
        ? Math.floor(maxCallsPerAgent * scaledAgents) 
        : 0;

      return { ...i, capacity: maxCalls };
    });

    setForecast(updatedForecast);
    setCapacityApplied(true);
    setViewMode('capacity');
  };

  const peakStaffValue = useMemo(() => {
    if (!forecast) return 0;
    return Math.max(...forecast.map(i => i.requiredAgents));
  }, [forecast]);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsProcessing(true);
    setError(null);
    setCapacityApplied(false);
    setViewMode('staffing');

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const data = new Uint8Array(event.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });

        const callsSheet = workbook.Sheets['Calls'] || workbook.Sheets[workbook.SheetNames[0]];
        const ahtSheet = workbook.Sheets['AHT'] || workbook.Sheets[workbook.SheetNames[1]];

        if (!callsSheet || !ahtSheet) {
          throw new Error('Could not find "Calls" and "AHT" tabs in the file.');
        }

        const callsData: any[][] = XLSX.utils.sheet_to_json(callsSheet, { header: 1 });
        const ahtData: any[][] = XLSX.utils.sheet_to_json(ahtSheet, { header: 1 });

        const intervals: ForecastInterval[] = [];
        const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2];

        for (let dow = 0; dow < 7; dow++) {
          hours.forEach((h, hIdx) => {
            const row = callsData.find(r => r[0] == h) || callsData[hIdx + 1];
            const ahtRow = ahtData.find(r => r[0] == h) || ahtData[hIdx + 1];

            if (row && ahtRow) {
              const callsWeek1 = Number(row[dow + 1]) || 0;
              const callsWeek2 = Number(row[dow + 8]) || 0;
              const ahtWeek1 = Number(ahtRow[dow + 1]) || 0;
              const ahtWeek2 = Number(ahtRow[dow + 8]) || 0;

              const avgCalls = (callsWeek1 + callsWeek2) / 2;
              const avgAht = (ahtWeek1 + ahtWeek2) / 2;

              const required = calculateRequiredAgents(avgCalls, avgAht);

              intervals.push({
                hour: h,
                dayOfWeek: dow,
                requiredAgents: required,
                avgCalls: Math.round(avgCalls),
                avgAht: Math.round(avgAht)
              });
            }
          });
        }

        setForecast(intervals);
      } catch (err: any) {
        setError(err.message);
      } finally {
        setIsProcessing(false);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const exportToExcel = () => {
    if (!forecast) return;
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2];
    
    const rows = hours.map(h => {
      const row: any = { Interval: `${h.toString().padStart(2, '0')}:00` };
      days.forEach((day, dow) => {
        const interval = forecast.find(i => i.dayOfWeek === dow && i.hour === h);
        if (viewMode === 'staffing') {
          row[day] = interval?.requiredAgents || 2;
        } else {
          row[day] = interval?.capacity || 0;
        }
      });
      return row;
    });

    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, viewMode === 'staffing' ? "Staffing Plan" : "Capacity Plan");
    XLSX.writeFile(workbook, `Mawsool_${viewMode === 'staffing' ? 'Staffing' : 'Capacity'}_Plan_${new Date().toISOString().split('T')[0]}.xlsx`);
  };

  const getIntensityClass = (val: number, isCapacity: boolean) => {
    if (isCapacity) return 'text-indigo-700 bg-indigo-50'; 
    if (val <= 2) return 'text-slate-400 bg-slate-50';
    if (val > 15) return 'text-white bg-red-500/80';
    if (val > 5) return 'text-slate-900 bg-amber-400/80';
    return 'text-emerald-700 bg-emerald-100/80';
  };

  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const hours = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2];

  return (
    <div className="space-y-10 animate-in fade-in duration-500">
      <div className="bg-indigo-900/5 p-8 rounded-[3rem] border border-indigo-100 flex flex-col md:flex-row items-center justify-between gap-8">
        <div className="flex items-center gap-5">
           <div className="w-14 h-14 bg-indigo-600 rounded-[1.5rem] flex items-center justify-center text-white shadow-xl">
              <i className="fa-solid fa-file-import text-2xl"></i>
           </div>
           <div>
              <p className="text-[10px] font-black uppercase text-indigo-600 tracking-widest leading-none">Local Intelligence Engine</p>
              <h3 className="text-2xl font-black text-slate-900 uppercase mt-1 tracking-tight">Staffing Planner</h3>
           </div>
        </div>
        
        <div className="flex items-center gap-3">
          <label className="group cursor-pointer block">
            <div className="px-8 py-4 bg-white rounded-3xl border-2 border-dashed border-slate-200 hover:border-indigo-500 transition-all flex items-center gap-4 shadow-sm">
              <i className="fa-solid fa-cloud-arrow-up text-indigo-500 group-hover:animate-bounce"></i>
              <div className="text-left">
                <p className="text-[10px] font-black uppercase text-slate-900">Upload Data</p>
                <p className="text-[8px] text-slate-500 uppercase tracking-widest mt-0.5">14d Calls & AHT Tabs</p>
              </div>
              <input type="file" className="hidden" accept=".csv, .xlsx" onChange={handleFileUpload} />
            </div>
          </label>
          
          {forecast && (
            <button 
              onClick={exportToExcel}
              className="px-8 py-4 bg-emerald-600 text-white rounded-3xl shadow-lg hover:bg-emerald-500 active:scale-95 transition-all flex items-center gap-3"
            >
              <i className="fa-solid fa-file-excel"></i>
              <span className="text-[10px] font-black uppercase tracking-widest">Export XLSX</span>
            </button>
          )}
        </div>
      </div>

      {forecast && !isProcessing && (
        <div className="bg-white border border-indigo-100 p-8 rounded-[3rem] shadow-sm animate-in slide-in-from-top-4 duration-500 space-y-6">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
            <div className="space-y-1">
              <h4 className="text-xs font-black uppercase tracking-widest text-indigo-600 flex items-center gap-2">
                <i className="fa-solid fa-sliders"></i> Scenario Planning: Capacity Analysis
              </h4>
              <p className="text-[10px] text-slate-500 font-bold uppercase">Determine handle limit based on available concurrent agents</p>
            </div>
            
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex flex-col gap-1.5">
                <label className="text-[9px] font-black text-slate-400 uppercase ml-1">Max Concurrent Agents</label>
                <div className="relative">
                  <input 
                    type="number" 
                    min="1" 
                    max="200" 
                    value={maxConcurrentInput}
                    onChange={(e) => setMaxConcurrentInput(parseInt(e.target.value) || 1)}
                    className="w-40 px-5 py-3 bg-slate-50 border border-slate-200 rounded-2xl text-sm font-black text-indigo-700 outline-none focus:border-indigo-500 transition-colors"
                  />
                  <div className="absolute right-4 top-1/2 -translate-y-1/2 text-[10px] text-slate-400 font-bold uppercase pointer-events-none">Agents</div>
                </div>
              </div>

              <button 
                onClick={handleCalculateCapacity}
                className="mt-4 lg:mt-0 px-8 py-3.5 bg-indigo-600 text-white font-black text-[10px] uppercase tracking-widest rounded-2xl shadow-md hover:bg-indigo-500 active:scale-95 transition-all flex items-center gap-2"
              >
                <i className="fa-solid fa-calculator"></i>
                Calculate Capacity
              </button>
            </div>
          </div>

          {capacityApplied && (
            <div className="flex items-center justify-between pt-4 border-t border-slate-50">
              <div className="flex items-center gap-4">
                <button 
                  onClick={() => setViewMode('staffing')}
                  className={`px-6 py-2 rounded-xl text-[9px] font-black uppercase tracking-widest transition-all ${viewMode === 'staffing' ? 'bg-indigo-600 text-white shadow-lg' : 'bg-slate-100 text-slate-500'}`}
                >
                  Staffing Roster
                </button>
                <button 
                  onClick={() => setViewMode('capacity')}
                  className={`px-6 py-2 rounded-xl text-[9px] font-black uppercase tracking-widest transition-all ${viewMode === 'capacity' ? 'bg-indigo-600 text-white shadow-lg' : 'bg-slate-100 text-slate-500'}`}
                >
                  Call Capacity
                </button>
              </div>

              {maxConcurrentInput < peakStaffValue && (
                <div className="flex items-center gap-2 text-red-500 animate-pulse">
                  <i className="fa-solid fa-triangle-exclamation text-xs"></i>
                  <p className="text-[10px] font-black uppercase tracking-tight">Capacity constrained: peak demand ({peakStaffValue}) exceeds available agents</p>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="p-6 bg-red-50 border border-red-100 rounded-3xl text-center">
          <p className="text-sm font-bold text-red-600 uppercase tracking-tighter">
            <i className="fa-solid fa-circle-exclamation mr-2"></i> {error}
          </p>
        </div>
      )}

      {isProcessing ? (
        <div className="py-20 flex flex-col items-center gap-4">
          <div className="w-10 h-10 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
          <p className="text-[10px] font-black uppercase tracking-widest text-slate-500">Executing Workload Model (75% Utilization)...</p>
        </div>
      ) : forecast ? (
        <div className="overflow-x-auto custom-scrollbar rounded-[3rem] border border-slate-100 shadow-xl bg-white">
          <table className="w-full border-collapse text-left min-w-[900px]">
            <thead>
              <tr className="bg-slate-50">
                <th className="p-6 border-b border-r border-slate-100 text-[10px] font-black uppercase text-slate-400 tracking-[0.2em] sticky left-0 z-20 bg-inherit">Interval</th>
                {days.map((day, i) => (
                  <th key={i} className="p-6 border-b border-slate-100 text-center text-[10px] font-black uppercase text-indigo-600 tracking-widest">{day}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {hours.map((h, hIdx) => {
                const displayHour = `${h.toString().padStart(2, '0')}:00 - ${(h === 23 ? 0 : h + 1).toString().padStart(2, '0')}:00`;
                return (
                  <tr key={hIdx} className="hover:bg-slate-50/50 transition-colors">
                    <td className="p-4 border-b border-r border-slate-100 font-black text-[10px] text-slate-500 uppercase tracking-widest sticky left-0 z-10 bg-white">
                      {displayHour}
                    </td>
                    {days.map((_, dow) => {
                      const interval = forecast.find(i => i.dayOfWeek === dow && i.hour === h);
                      const required = interval?.requiredAgents || 2;
                      const capacity = interval?.capacity || 0;
                      
                      const displayValue = viewMode === 'staffing' ? required : capacity;
                      
                      return (
                        <td 
                          key={dow} 
                          title={viewMode === 'capacity' ? "Max Calls (90/10 Assumed – 75% Utilization)" : `Staffing needed based on 75% utilization`}
                          className={`p-4 border-b border-r border-slate-100 text-center font-black transition-all ${getIntensityClass(displayValue, viewMode === 'capacity')}`}
                        >
                          <span className="text-lg">
                            {displayValue}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="py-20 text-center space-y-4 bg-slate-50 rounded-[3rem] border border-slate-100">
           <i className="fa-solid fa-table-list text-5xl text-slate-200"></i>
           <p className="text-sm font-bold text-slate-400 uppercase tracking-widest">Upload local history to generate roster</p>
        </div>
      )}

      <div className="bg-slate-50 p-10 rounded-[3rem] border border-slate-100 space-y-6">
        <h4 className="text-[10px] font-black uppercase text-slate-500 tracking-[0.2em] flex items-center gap-2">
          <i className="fa-solid fa-circle-info text-indigo-500"></i> Capacity Assumed (90/10 Logic)
        </h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-8">
          <div className="space-y-1">
            <p className="text-[8px] font-black text-slate-400 uppercase">Target Utilization</p>
            <p className="text-xs font-bold text-slate-700">75% (Balanced Workload Factor)</p>
          </div>
          <div className="space-y-1">
            <p className="text-[8px] font-black text-slate-400 uppercase">Availability Factor</p>
            <p className="text-xs font-bold text-slate-700">8h Shift / 1h Break (87.5% Available)</p>
          </div>
          <div className="space-y-1">
            <p className="text-[8px] font-black text-slate-400 uppercase">Minimum Floor</p>
            <p className="text-xs font-bold text-slate-700">Min. 2 Agents active in every interval</p>
          </div>
          <div className="space-y-1">
            <p className="text-[8px] font-black text-slate-400 uppercase">Capacity Rule</p>
            <p className="text-xs font-bold text-slate-700">Max Calls = (Agents × 2700) / AHT</p>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PlannerTab;
